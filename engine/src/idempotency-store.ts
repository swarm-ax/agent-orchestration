import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";

import { holdFlock } from "./commands/landing/forge/flock.ts";
import { useFlock } from "./commands/landing/forge/node-locks.ts";
import {
  answers,
  attempt,
  parseReceipt,
  PythonReceipt,
  refused,
  settle,
  UnreadReceipt,
  type IdempotencyBackend,
  type Receipt,
} from "./idempotency-receipt.ts";
import { BACKEND_ENV, sqliteReceipts } from "./idempotency-sqlite.ts";
import { pythonRegex } from "./parity/regex.ts";
import { readRegularFile } from "./regular-file.ts";

export type { Completion, Revalidate } from "./idempotency-receipt.ts";
export { encode, isDurableFailure } from "./idempotency-receipt.ts";

// Once a keyed landing asked its forge, none of its locks may send it to Python.
useFlock(holdFlock);

const flock = "/usr/bin/flock";
const filename = pythonRegex(String.raw`^[a-f0-9]{64}\.json\Z`);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lock = (root: string, name: string) => join(root, "lock-" + name.slice(0, 3));

const NO_ACCESS = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT"]);
/** A step of the store itself, whose lack of access is the answer in Python too. */
function access<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    const denied = NO_ACCESS.has((error as NodeJS.ErrnoException).code ?? "");
    throw denied ? new UnreadReceipt() : error;
  }
}

function locked<T>(path: string, wait: boolean, work: () => T): T | undefined {
  const flags = fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW;
  const fd = access(() => fs.openSync(path, flags, 0o600));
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
function read(path: string): Receipt | undefined {
  let bytes: Buffer;
  try {
    const info = fs.lstatSync(path, { throwIfNoEntry: false });
    if (info && !info.isFile() && !info.isDirectory()) throw new PythonReceipt();
    bytes = readRegularFile(path);
  } catch (error) {
    if (error instanceof PythonReceipt) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new UnreadReceipt();
  }
  return parseReceipt(decoder.decode(bytes));
}
/** `_sweep`, before the key is looked at: a store it may not clean runs nothing, as in Python. */
function sweep(root: string, now: number, expiry: number) {
  const stamp = join(root, ".sweep");
  const written = () => fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const recent = () => {
    const age = now - access(written);
    return age >= 0 && age < 3600000;
  };
  if (
    recent() ||
    locked(stamp + ".lock", true, () => {
      if (recent()) return false;
      access(() => publish(stamp, ""));
      return true;
    }) !== true
  )
    return;
  for (const name of access(() => fs.readdirSync(root))) {
    if (!filename.test(name)) continue;
    const path = join(root, name);
    try {
      if (fs.statSync(path).mtimeMs <= expiry)
        locked(lock(root, name), false, () => {
          if (read(path)?.result !== undefined && fs.statSync(path).mtimeMs <= expiry)
            fs.unlinkSync(path);
        });
    } catch (error) {
      // An invalid or concurrently removed sibling cannot authorize a retry.
      if (error instanceof UnreadReceipt) throw error;
    }
  }
}
// The caller supplies the canonical scope, validated retention and Python argument fingerprint.
// Undefined alone permits fallback. Nothing after the mutation may turn a commit into a retry.
export const fileFlock: IdempotencyBackend = (
  root,
  key,
  days,
  reservation,
  invoke,
  options = {},
) => {
  const name = createHash("sha256").update(key).digest("hex");
  const path = join(root, name + ".json");
  const now = Date.now(),
    expiry = now - days * 86400000;
  const { admit } = options;
  const slot = {
    path,
    read: () => read(path),
    written: () => fs.statSync(path).mtimeMs,
    write: (text: string) => access(() => publish(path, text)),
  };
  const stored = (): boolean => {
    if (!access(() => fs.lstatSync(path, { throwIfNoEntry: false }))) return false;
    try {
      const existing = read(path);
      return existing !== undefined && answers(slot, existing, expiry);
    } catch {
      return true; // `settle` names what is wrong with it.
    }
  };
  return attempt((state) => {
    fs.accessSync(flock, fs.constants.X_OK);
    if (admit && !stored() && !admit()) return;
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) {
      try {
        access(() => fs.mkdirSync(root, { mode: 0o700 }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const info = fs.lstatSync(root);
    if (info.isFile())
      return refused(`set ${BACKEND_ENV}=sqlite and retry: ${root} is a SQLite receipt store`);
    if (!info.isDirectory()) return undefined;
    sweep(root, now, expiry);
    return locked(lock(root, name), true, () =>
      settle(slot, expiry, reservation, invoke, options, state),
    );
  });
};

/**
 * The receipt store `AO_IDEMPOTENCY_BACKEND` names. Python writes only `file-flock`, the default.
 * rpc-idempotency.ts still calls `fileFlock`, so the setting takes effect once it calls this.
 * @public
 */
export function receiptBackend(env: NodeJS.ProcessEnv): IdempotencyBackend {
  const name = env[BACKEND_ENV] ?? "file-flock";
  if (name === "file-flock") return fileFlock;
  if (name === "sqlite") return sqliteReceipts;
  return () => refused(`set ${BACKEND_ENV} to file-flock or sqlite, or unset it, and retry`);
}
