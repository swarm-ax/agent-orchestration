import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

import { record } from "./contracts.ts";
import { pythonRegex } from "./parity/regex.ts";

export type Output = { status: number; stdout: string; stderr: string };
type Reservation = { fingerprint: string; ledger: string };
type Receipt = { fingerprint: string; result?: Output };
export type IdempotencyBackend = (
  root: string,
  key: string,
  days: number,
  reservation: Reservation,
  invoke: () => {
    result: Output;
    streams: string[];
    files: { path: string; transient: boolean }[];
  },
) => Output;
export const flock = "/usr/bin/flock";
const filename = pythonRegex(String.raw`^[a-f0-9]{64}\.json\Z`);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lock = (root: string, name: string) => join(root, "lock-" + name.slice(0, 3));

function locked<T>(path: string, wait: boolean, work: () => T): T | undefined {
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    // flock(1) locks the inherited open file description. Node retains it until close or death.
    const acquired = spawnSync(flock, ["-x", ...(wait ? ["-w", "20"] : ["-n"]), "3"], {
      stdio: ["ignore", "ignore", "pipe", fd],
      env: {},
      timeout: 22000,
    });
    if (!wait && acquired.status === 1) return undefined;
    const current = statSync(path),
      held = fstatSync(fd);
    if (
      acquired.status !== 0 ||
      !held.isFile() ||
      held.ino !== current.ino ||
      held.dev !== current.dev
    )
      throw Error("receipt lock unavailable");
    return work();
  } finally {
    closeSync(fd);
  }
}
function publish(path: string, text: string) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
function read(path: string): Receipt | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const data: unknown = JSON.parse(
    decoder.decode(bytes),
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
    const age = now - (statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0);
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
  for (const name of readdirSync(root)) {
    if (!filename.test(name)) continue;
    const path = join(root, name);
    try {
      if (statSync(path).mtimeMs <= expiry)
        locked(lock(root, name), false, () => {
          if (read(path)?.result !== undefined && statSync(path).mtimeMs <= expiry)
            unlinkSync(path);
        });
    } catch {
      continue;
    } // An invalid or concurrently removed sibling cannot authorize a retry.
  }
}
export const fileFlock: IdempotencyBackend = (root, key, days, reservation, invoke) => {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const name = createHash("sha256").update(key).digest("hex");
  const path = join(root, name + ".json");
  const now = Date.now(),
    expiry = now - days * 86400000;
  sweep(root, now, expiry);
  const result = locked(lock(root, name), true, () => {
    const existing = read(path);
    if (
      existing !== undefined &&
      (existing.result === undefined || statSync(path).mtimeMs > expiry)
    ) {
      if (existing.fingerprint !== reservation.fingerprint || existing.result === undefined)
        throw Error("conflicting or interrupted mutation");
      return existing.result;
    }
    publish(path, JSON.stringify(reservation));
    const output = invoke();
    publish(path, JSON.stringify({ ...reservation, ...output }));
    return output.result;
  });
  if (result === undefined) throw Error("lock unavailable");
  return result;
};
