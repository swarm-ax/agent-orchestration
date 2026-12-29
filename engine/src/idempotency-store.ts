import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, join } from "node:path";

import { record } from "./contracts.ts";
import { DurableError, syncReceipt, type Outputs } from "./idempotency-durable.ts";
import { pythonRegex } from "./parity/regex.ts";
import { withBeforeWrite } from "./slice-router/wrote.ts";

type Output = { status: number; stdout: string; stderr: string };
type Reservation = { fingerprint: string; ledger: string };
type Receipt = Partial<Outputs> & {
  fingerprint: string;
  ledger?: string;
  result?: Output;
  forge_range?: unknown;
};
/** `message` is the text Python's CLI prints after `action: `. */
type Outcome = { result: Output } | { code: -32000 | -32603; message: string } | undefined;
export type Completion = { result: Output } & Outputs;
/** Whether a stored result still stands: it, the hold that replaces it, or `undefined` for Python. */
export type Revalidate = (previous: Output, range: unknown) => Output | undefined;
type IdempotencyBackend = (
  root: string,
  key: string,
  days: number,
  reservation: Reservation,
  invoke: () => Completion | undefined,
  options?: {
    durable?: { cwd: string; env: NodeJS.ProcessEnv } | undefined;
    revalidate?: Revalidate | undefined;
  },
) => Outcome;

const INTERRUPTED =
  "inspect the interrupted mutation and its receipt before retrying with a fresh key";
const CONFLICT =
  "reuse the original command and arguments for this key or pass a new --idempotency-key";
const UNREAD =
  "restore access to the idempotency receipts directory and check the mutation state before retrying";
const refused = (message: string): Outcome => ({ code: -32000, message });

const flock = "/usr/bin/flock";
const filename = pythonRegex(String.raw`^[a-f0-9]{64}\.json\Z`);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lock = (root: string, name: string) => join(root, "lock-" + name.slice(0, 3));

function locked<T>(path: string, wait: boolean, work: () => T): T | undefined {
  const fd = fs.openSync(
    path,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    // flock(1) locks the inherited open file description. Node retains it until close or death.
    const acquired = spawnSync(flock, ["-x", ...(wait ? ["-w", "20"] : ["-n"]), "3"], {
      stdio: ["ignore", "ignore", "pipe", fd],
      env: {},
      timeout: 22000,
    });
    if (!wait && acquired.status === 1) return undefined;
    const current = fs.lstatSync(path),
      held = fs.fstatSync(fd);
    if (
      acquired.status !== 0 ||
      !held.isFile() ||
      held.ino !== current.ino ||
      held.dev !== current.dev
    )
      throw Error("receipt lock unavailable");
    return work();
  } finally {
    fs.closeSync(fd);
  }
}
// Match json.dumps for the receipt schema, including separators and ASCII escapes.
function receiptText(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(receiptText).join(", ") + "]";
  if (record(value)) {
    const fields = Object.entries(value).map(([k, v]) => JSON.stringify(k) + ": " + receiptText(v));
    return "{" + fields.join(", ") + "}";
  }
  return encode(value);
}
export function encode(value: unknown): string {
  const text = JSON.stringify(value);
  let ascii = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    ascii += code < 127 ? text[i] : "\\u" + code.toString(16).padStart(4, "0");
  }
  return ascii;
}

function publish(path: string, text: string) {
  const temp = path + "." + randomUUID();
  try {
    fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, path);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
/** A receipt only Python reads: it follows links and accepts the NaN and Infinity constants. */
class PythonReceipt extends Error {}
function read(path: string): Receipt | undefined {
  const info = fs.lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isFile() && !info.isDirectory()) throw new PythonReceipt();
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const text = decoder.decode(bytes);
  if (text.includes("NaN") || text.includes("Infinity")) throw new PythonReceipt();
  const data: unknown = JSON.parse(
    text,
    (_key: string, value: unknown, ctx: { source?: string }) => {
      if (typeof value === "number" && String(value) !== ctx.source && ctx.source !== "-0")
        return null;
      return value;
    },
  );
  if (
    !record(data) ||
    typeof data.fingerprint !== "string" ||
    (data.ledger !== undefined && (typeof data.ledger !== "string" || !isAbsolute(data.ledger)))
  )
    throw Error("invalid receipt");
  const result = data.result;
  if (
    result !== undefined &&
    (!record(result) ||
      !Number.isSafeInteger(result.status) ||
      typeof result.stdout !== "string" ||
      typeof result.stderr !== "string")
  )
    throw Error("invalid result");
  return data as Receipt;
}
function sweep(root: string, now: number, expiry: number) {
  const stamp = join(root, ".sweep");
  const recent = () => {
    const age = now - (fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    return age >= 0 && age < 3600000;
  };
  if (
    recent() ||
    locked(stamp + ".lock", true, () => {
      if (recent()) return false;
      publish(stamp, "");
      return true;
    }) !== true
  )
    return;
  for (const name of fs.readdirSync(root)) {
    if (!filename.test(name)) continue;
    const path = join(root, name);
    try {
      if (fs.statSync(path).mtimeMs <= expiry)
        locked(lock(root, name), false, () => {
          if (read(path)?.result !== undefined && fs.statSync(path).mtimeMs <= expiry)
            fs.unlinkSync(path);
        });
    } catch {
      continue;
    } // An invalid or concurrently removed sibling cannot authorize a retry.
  }
}
// The caller supplies the canonical scope, validated retention and Python argument fingerprint.
// Undefined alone permits fallback. Never let a cleanup error turn a commit into a retry.
export const fileFlock: IdempotencyBackend = (
  root,
  key,
  days,
  reservation,
  invoke,
  { durable, revalidate } = {},
) => {
  const name = createHash("sha256").update(key).digest("hex");
  const path = join(root, name + ".json");
  const now = Date.now(),
    expiry = now - days * 86400000;
  const state = { published: false };
  let outcome: Outcome;
  try {
    fs.accessSync(flock, fs.constants.X_OK);
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) {
      try {
        fs.mkdirSync(root, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    if (!fs.lstatSync(root).isDirectory()) return;
    outcome = locked<Outcome>(lock(root, name), true, () => {
      let existing;
      try {
        existing = read(path);
      } catch (error) {
        if (error instanceof PythonReceipt) return undefined;
        const unparsed = error instanceof SyntaxError || error instanceof TypeError;
        if (!unparsed && error instanceof Error && "errno" in error) return refused(UNREAD);
        return refused(
          `inspect the ${unparsed ? "unreadable" : "invalid"} idempotency receipt before retrying the mutation`,
        );
      }
      if (existing && (existing.result === undefined || fs.statSync(path).mtimeMs > expiry)) {
        if (existing.fingerprint !== reservation.fingerprint) return refused(CONFLICT);
        if (durable) syncReceipt(path, existing.ledger ?? reservation.ledger, existing, durable);
        if (!existing.result) return refused(INTERRUPTED);
        const { result, forge_range: range } = existing;
        const standing = revalidate ? revalidate(result, range) : result;
        return standing && { result: standing };
      }
      const output = withBeforeWrite(() => {
        publish(path, receiptText(reservation));
        state.published = true;
      }, invoke);
      if (!output) return state.published ? { code: -32603, message: INTERRUPTED } : undefined;
      publish(path, receiptText({ ...reservation, ...output }));
      state.published = true;
      if (durable) syncReceipt(path, reservation.ledger, output, durable);
      return { result: output.result };
    });
  } catch (error) {
    if (error instanceof DurableError) return refused(error.message);
    return state.published ? { code: -32603, message: INTERRUPTED } : undefined;
  }
  if (outcome && "result" in outcome) {
    try {
      sweep(root, now, expiry);
    } catch {
      // Cleanup is opportunistic and runs only after releasing the key.
    }
  }
  return outcome;
};
