// What `_sweep` and the receipt lock of `orch_idempotency.py` would meet, read before the engine
// writes anything. Python walks the store in one order: the sweep, this key's lock, its receipt.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";

import { flock } from "./commands/landing/forge/file-lock.ts";
import { Defer } from "./commands/review/report-text.ts";
import {
  isInvalid,
  parseReceipt,
  PythonReceipt,
  PythonResult,
  UnreadReceipt,
  type Beside,
  type Receipt,
  type Standing,
} from "./idempotency-receipt.ts";
import { pythonRegex } from "./parity/regex.ts";
import { judging } from "./slice-router/wrote.ts";

/**
 * `run` may use the store, `python` is Python's call. `refuse` is its refusal before its first write
 * and `stop` the same refusal once the sweep has written its mark.
 */
export type Admission = "run" | "refuse" | "stop" | "python";

const receiptName = pythonRegex(String.raw`^[a-f0-9]{64}\.json\Z`);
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

/** `os.path.getmtime` in milliseconds, or `undefined` for its FileNotFoundError. Throws like Python. */
function changed(path: string): number | undefined {
  try {
    return fs.statSync(path).mtimeMs;
  } catch (error) {
    // `throwIfNoEntry` would also hide a link below a file, which stops Python.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The receipts in the order of `os.scandir`, which `readdirSync` sorts. What a sweep has deleted
 * when a receipt stops it depends on that order.
 */
export function receipts(root: string): string[] {
  const names: string[] = [];
  const dir = fs.opendirSync(root);
  try {
    for (let next = dir.readSync(); next; next = dir.readSync())
      if (receiptName.test(next.name)) names.push(next.name);
  } finally {
    dir.closeSync();
  }
  return names;
}

/** Whether Python last swept within the hour. Throws where Python cannot read the mark. */
export function sweptRecently(stamp: string, now: number): boolean {
  // `now` has whole milliseconds and the mark does not.
  const age = now - Math.floor(changed(stamp) ?? 0);
  return age >= 0 && age < 3600000;
}
export const isExpired = (path: string, expiry: number): boolean =>
  (changed(path) ?? Infinity) <= expiry;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** `_read_receipt`. Only Python reads a device, or a link unless the caller `follows` it. */
export function readReceipt(path: string, follows = false): Receipt | undefined {
  let bytes: Buffer;
  try {
    if (!follows && fs.lstatSync(path).isSymbolicLink()) throw new PythonReceipt();
    // Python waits for ever to open a pipe. Here it is as unreadable as a socket or a directory.
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const info = fs.fstatSync(fd);
      if (info.isCharacterDevice()) throw new PythonReceipt();
      if (!info.isFile()) throw new UnreadReceipt();
      bytes = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error instanceof PythonReceipt) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new UnreadReceipt();
  }
  return parseReceipt(decoder.decode(bytes));
}

/**
 * Whether the sweep may delete this expired receipt: it holds a result. One that Python skips as
 * invalid stays. Throws for every other one, so that no unknown entry is passed over.
 */
export function isFinished(path: string): boolean {
  try {
    return readReceipt(path, true)?.result !== undefined;
  } catch (error) {
    if (error instanceof PythonResult) return true;
    if (isInvalid(error)) return false;
    throw error;
  }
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

/** What the sweep meets in one receipt. */
function swept(root: string, name: string, expiry: number): Admission {
  const path = join(root, name);
  const lock = receiptLock(root, name);
  try {
    if (!isExpired(path, expiry)) return "run";
  } catch {
    return "stop";
  }
  const way = lockFile(lock, true);
  if (way !== "run") return way === "refuse" ? "stop" : way;
  try {
    isFinished(path);
    return "run";
  } catch (error) {
    // Ahead of a batch Python gets what only the lock could tell.
    if (!judging() && held(lock)) return "run";
    return error instanceof PythonReceipt || error instanceof Defer ? "python" : "stop";
  }
}

/** A due sweep, walked without writing. */
function sweep(root: string, expiry: number, writable: boolean): Admission {
  const stamp = join(root, ".sweep");
  const lock = lockFile(stamp + ".lock", writable);
  if (lock !== "run") return lock;
  if (!writable) return "refuse";
  if (entry(stamp)?.isDirectory() === true || !allows(root, R_OK)) return "stop";
  for (const name of receipts(root)) {
    const way = swept(root, name, expiry);
    if (way !== "run") return way;
  }
  return "run";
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
  const way = recent ? "run" : sweep(root, expiry, writable);
  if (way !== "run") return way;
  const lock = lockFile(receiptLock(root, name), writable);
  if (lock !== "run") return recent || lock === "python" ? lock : "stop";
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
