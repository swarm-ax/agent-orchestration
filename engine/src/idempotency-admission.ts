// What `_sweep` and the receipt lock of `orch_idempotency.py` would meet, read before the engine
// writes anything. Python walks the store in one order: the sweep, this key's lock, its receipt.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";

import { MIGRATING_SUFFIX } from "./idempotency-migrate.ts";
import type { Beside, Standing } from "./idempotency-receipt.ts";
import { pythonRegex } from "./parity/regex.ts";

/** `run` may use the store, `refuse` is Python's refusal before its first write, `python` is its call. */
export type Admission = "run" | "refuse" | "python";

export const flock = "/usr/bin/flock";

export const receiptName = pythonRegex(String.raw`^[a-f0-9]{64}\.json\Z`);
const { R_OK, W_OK, X_OK } = fs.constants;
/** Permanent lock files are shared by prefix so their count stays bounded. */
export const receiptLock = (root: string, name: string): string =>
  join(root, "lock-" + name.slice(0, 3));
const entry = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false });

function allows(path: string, mode: number): boolean {
  try {
    fs.accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/** Whether Python last swept within the hour. Throws where Python cannot read the mark. */
export function sweptRecently(stamp: string, now: number): boolean {
  // `now` has whole milliseconds and the mark does not.
  const age = now - Math.floor(fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  return age >= 0 && age < 3600000;
}

/** Opening `path` with `a+b`: what Python does before it holds a lock. */
function lockFile(path: string, writable: boolean): Admission {
  const info = entry(path);
  if (!info) return writable ? "run" : "refuse";
  if (info.isDirectory()) return "refuse";
  if (!info.isFile()) return "python";
  return allows(path, R_OK | W_OK) ? "run" : "refuse";
}

/** Whether another process holds this lock file. The sweep then skips the receipt without reading it. */
function held(path: string): boolean {
  if (!entry(path)) return false;
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    return (
      spawnSync(flock, ["-sn", "3"], { stdio: ["ignore", "ignore", "ignore", fd], env: {} })
        .status === 1
    );
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether the sweep goes through a link: Python follows it, the engine does not. */
function linked(root: string, name: string, expiry: number): boolean {
  const path = join(root, name);
  const info = fs.statSync(path, { throwIfNoEntry: false });
  if (!info || info.mtimeMs > expiry) return false;
  const lock = receiptLock(root, name);
  return (
    lockFile(lock, true) === "python" || (entry(path)?.isSymbolicLink() === true && !held(lock))
  );
}

/** A due sweep, walked without writing. What stops it after its mark stops the engine's sweep too. */
function sweep(root: string, expiry: number, writable: boolean): Admission {
  const lock = lockFile(join(root, ".sweep.lock"), writable);
  if (lock !== "run") return lock;
  if (!writable) return "refuse";
  if (!allows(root, R_OK)) return "run";
  const names = fs.readdirSync(root).filter((name) => receiptName.test(name));
  return names.some((name) => linked(root, name, expiry)) ? "python" : "run";
}

function existing(
  root: string,
  name: string,
  now: number,
  expiry: number,
  beside: Beside | undefined,
  standing: () => Standing,
): Admission {
  const writable = allows(root, W_OK);
  let recent: boolean;
  try {
    recent = sweptRecently(join(root, ".sweep"), now);
  } catch {
    return "refuse";
  }
  const own = entry(join(root, name + ".json"));
  if (own?.isSymbolicLink() === true) return "python";
  const swept = recent ? "run" : sweep(root, expiry, writable);
  if (swept !== "run") return swept;
  const lock = lockFile(receiptLock(root, name), writable);
  // After a due sweep the mark is written first, and the closed lock file refuses then.
  if (lock !== "run") return recent || lock === "python" ? lock : "run";
  if (!writable && !own) return "refuse";
  const stored = own && standing();
  // Python answers this key from its receipt alone, whatever else is closed.
  if (stored === "settled") return "run";
  if (!writable && stored === "rerun") return "python";
  const needed = own ? beside === "always" : beside !== undefined;
  return !needed || allows(dirname(root), W_OK | X_OK) ? "run" : "python";
}

/**
 * Reads the store the way one keyed call would use it. Nothing is created or written.
 * `standing` reads this key's receipt.
 * `beside` names what also writes in the directory that holds the store: Python answers it when
 * that directory is closed, before the engine reads a forge or takes the lock.
 */
export function admission(
  root: string,
  name: string,
  now: number,
  expiry: number,
  beside: Beside | undefined,
  standing: () => Standing,
): Admission {
  try {
    if (entry(`${root}${MIGRATING_SUFFIX}`) !== undefined) return "refuse";
    const info = entry(root);
    if (!info) {
      if (allows(dirname(root), W_OK | X_OK)) return "run";
      // Python also creates a missing parent.
      return entry(dirname(root)) ? "refuse" : "python";
    }
    // A file proves no store format. Python refuses it untouched.
    if (info.isFile()) return "refuse";
    if (!info.isDirectory()) return "python";
    return existing(root, name, now, expiry, beside, standing);
  } catch {
    return "python";
  }
}
