import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import type { LockDbHandle } from "../../index-store/locks.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { holdLockDb } from "../shared/lock-db.ts";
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
/** The permanent lock database Python's writers hold beside the ledger they append to. The index
 *  store takes `<ledger>.lock.sqlite` while a Python writer holds this one, so the names differ. */
export const LEDGER_LOCK = ".write.lock.sqlite";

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

/** Archive or rollup segments beside `real`: the ledger has rotated, which only Python handles. */
export function rotated(real: string): boolean {
  const name = basename(real);
  return readdirSync(dirname(real)).some(
    (entry) => entry.startsWith(`${name}.archive-`) || entry.startsWith(`${name}.rollup`),
  );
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
  const locked = exists(real + LEDGER_LOCK);
  if (locked) allow(real + LEDGER_LOCK, WRITABLE);
  if (!found || !locked) allow(folder, constants.R_OK | constants.W_OK | constants.X_OK);
  return real;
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

/**
 * Runs `work` under the writers' lock of `real`. A lock that is unusable or busy defers before any
 * write, and a release that fails is ignored: the row may be on disk, so it cannot end in a retry.
 */
export function withLedgerLock<T>(real: string, work: () => T): T {
  let held: LockDbHandle;
  try {
    held = holdLockDb(real + LEDGER_LOCK);
  } catch {
    return deferNow("ledger lock is unusable or busy");
  }
  try {
    return work();
  } finally {
    try {
      held.release();
    } catch {
      // closing the connection dropped the lock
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
 * the first byte every failure defers; after it, `AppendFailed` is thrown instead. `guard` runs
 * under the lock before the ledger is opened (Python's `validate_effect` in `commit`); what it
 * throws leaves the ledger untouched. `ready` runs once the ledger is open, after every check that
 * defers and right before the first byte.
 */
export function appendLine(
  real: string,
  line: string,
  durable: boolean,
  guard?: () => void,
  ready?: () => void,
): void {
  const fd = withLedgerLock(real, () => {
    guard?.();
    const opened = openLedger(real, durable);
    try {
      ready?.();
      writeRow(opened, line);
      return opened;
    } catch (error) {
      release(opened);
      throw error;
    }
  });
  try {
    if (durable) fsyncSync(fd);
  } catch (error) {
    throw new AppendFailed(`syncing the row failed: ${(error as Error).message}`);
  } finally {
    release(fd);
  }
}
