import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

/** `DECISION_BYTES` in orch_ledger.py: a larger active ledger rotates, which only Python does. */
export const ROTATE_BYTES = 2 * 1024 * 1024;
const ID = pythonRegex(String.raw`^[A-Za-z0-9._-]{1,128}\Z`);
const WRITABLE = constants.R_OK | constants.W_OK;

/** Open once, never through a link and never blocking; modes follow the umask as Python's `a+`. */
const OPEN =
  constants.O_RDWR |
  constants.O_APPEND |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

type Env = Readonly<Record<string, string | undefined>>;
type Locker = readonly [file: string, args: readonly string[]];
/** Python writers take `flock(2)`; either helper locks the descriptor it inherits as stdin. */
const LOCKERS: readonly Locker[] = [
  ["flock", ["-x", "0"]],
  ["python3", ["-I", "-S", "-c", "import fcntl; fcntl.flock(0, fcntl.LOCK_EX)"]],
];

/** A failure after the first byte was attempted: the row may exist, so it is never a `defer`. */
export class AppendFailed extends Error {}

/** The host identity Python stamps on every row; the first write on a host creates it, so defer. */
export function hostId(env: Env): string {
  const forced = env.AO_HOST_ID ?? "";
  if (forced !== "") return ID.test(forced) ? forced : deferNow("host id needs Python");
  const xdg = env.XDG_STATE_HOME ?? "";
  const home = env.HOME ?? "";
  const state = xdg === "" ? (home === "" ? "" : join(home, ".local", "state")) : xdg;
  const path = join(state, "agent-orchestration", "host-id");
  if (!isAbsolute(state) || isAbsent(path)) return deferNow("host id is created by Python");
  const text = textOf(readBounded(path, 256), 256);
  const value = text?.endsWith("\n") === true ? text.slice(0, -1) : text;
  return value !== undefined && ID.test(value) ? value : deferNow("host id needs Python");
}

function exists(path: string): boolean {
  if (isAbsent(path)) return false;
  if (!lstatSync(path).isFile()) deferNow("ledger path is not a regular file");
  return true;
}

function allow(path: string, mode: number): void {
  try {
    accessSync(path, mode);
  } catch {
    deferNow("ledger path is not writable");
  }
}

/** Everything Python reads before its first write; any surprise defers while nothing is written. */
export function ledgerPath(ledger: string): string {
  const folder = realpathSync(dirname(ledger));
  const real = join(folder, basename(ledger));
  const found = exists(real);
  if (!isAbsent(real + ".order") || !isAbsent(real + ".usage.jsonl"))
    deferNow("split or ordered ledger");
  if ((lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= ROTATE_BYTES)
    deferNow("ledger needs rotation");
  if (found) allow(real, WRITABLE);
  const locked = exists(real + ".lock");
  if (locked) allow(real + ".lock", WRITABLE);
  if (!found || !locked) allow(folder, constants.R_OK | constants.W_OK | constants.X_OK);
  return real;
}

/** The first lock helper that is executable on the caller's PATH, found without touching disk. */
function findLocker(path: string | undefined): Locker {
  for (const locker of LOCKERS)
    for (const dir of (path ?? "").split(":")) {
      const file = join(dir, locker[0]);
      try {
        accessSync(file, constants.X_OK);
        if (isAbsolute(file) && statSync(file).isFile()) return [file, locker[1]];
      } catch {
        // not here: try the next directory
      }
    }
  return deferNow("no flock or python3 on PATH");
}

/** Opens `path` once and keeps it only if that very descriptor is a regular file. */
function openPlain(path: string): number {
  let fd = -1;
  try {
    fd = openSync(path, OPEN, 0o666);
    if (fstatSync(fd).isFile()) return fd;
  } catch {
    // ELOOP, ENXIO, EISDIR, EACCES, ...: all end in the deferral below
  }
  if (fd >= 0) closeSync(fd);
  return deferNow("ledger path is not a plain file");
}

/** `_file_lock`: lock, then retry when the lock file was replaced while this writer waited. */
function lockFile(path: string, locker: Locker, env: Env): number {
  for (;;) {
    const fd = openPlain(path);
    let held = false;
    try {
      const [file, args] = locker;
      const run = spawnSync(file, args, { stdio: [fd, "ignore", "ignore"], env });
      if (run.error !== undefined || run.status !== 0) deferNow("lock helper failed");
      const current = lstatSync(path, { throwIfNoEntry: false });
      const opened = fstatSync(fd);
      held = current?.ino === opened.ino && current.dev === opened.dev;
      if (held) return fd;
    } finally {
      if (!held) closeSync(fd);
    }
  }
}

function syncDirectory(folder: string): void {
  const fd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The ledger, opened under the lock. While it holds no row its directory entry may not be durable
 *  (just created, or left empty by a writer that never synced): sync it before the lock is released. */
function openLedger(real: string, durable: boolean): number {
  if (!isAbsent(real + ".order") || !isAbsent(real + ".usage.jsonl"))
    deferNow("split or ordered ledger");
  const fd = openPlain(real);
  try {
    const size = fstatSync(fd).size;
    if (size >= ROTATE_BYTES) deferNow("ledger needs rotation");
    if (size === 0 && durable) syncDirectory(dirname(real));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** `_ledger_writer`: repair a missing newline, then one append; from here on a failure is loud. */
function writeRow(fd: number, line: string): void {
  const size = fstatSync(fd).size;
  const last = Buffer.alloc(1);
  const broken = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  const bytes = Buffer.from((broken ? "\n" : "") + line);
  try {
    for (let at = 0; at < bytes.length;) {
      const done = writeSync(fd, bytes, at);
      if (done <= 0) throw new Error("write returned no progress");
      at += done;
    }
  } catch (error) {
    throw new AppendFailed(`writing the row failed: ${(error as Error).message}`);
  }
}

const release = (fd: number): void => {
  try {
    closeSync(fd);
  } catch {
    // the descriptor is gone either way and the row (if any) was checked by fsync
  }
};

/**
 * One row appended as `_ledger_writer` does under the writers' lock. `durable` adds the fsync
 * Python's direct path leaves out; it runs after the lock is released, so concurrent writers share
 * the journal commit while each still returns only once its own row is on stable storage. Before
 * the first byte every failure defers; after it, `AppendFailed` is thrown instead.
 */
export function appendLine(real: string, line: string, env: Env, durable: boolean): void {
  const locker = findLocker(env.PATH);
  const lock = lockFile(real + ".lock", locker, env);
  let fd = -1;
  try {
    fd = openLedger(real, durable);
    writeRow(fd, line);
  } catch (error) {
    if (fd >= 0) release(fd);
    throw error;
  } finally {
    release(lock);
  }
  try {
    if (durable) fsyncSync(fd);
  } catch (error) {
    throw new AppendFailed(`syncing the row failed: ${(error as Error).message}`);
  } finally {
    release(fd);
  }
}
