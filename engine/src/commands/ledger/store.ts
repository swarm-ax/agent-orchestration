import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { markWrite, recordOutput } from "../../slice-router/wrote.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { holdLockDb, tryLockDb } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import {
  checkFdOwner,
  checkHoldOwnership,
  checkHostIdCreatable,
  ensureDirs,
  hostIdPath,
  moveHostIdLocked,
  needsCreateCheck,
  prepareLedgerDir,
  resolveLedgerDir,
} from "./host-dir.ts";
import { archivesOf, suffixesOf } from "./reader.ts";

/** Hold the non-blocking SQLite writer lock across strict hold append + index persistence. */
export function withHoldWriteLock(ledger: string, work: () => void): void {
  const { realDir } = resolveLedgerDir(dirname(ledger));
  const lock = join(realDir, basename(ledger)) + LEDGER_LOCK;
  let held: ReturnType<typeof tryLockDb>;
  try {
    held = tryLockDb(lock);
  } catch {
    return deferNow("ledger lock is unusable or busy");
  }
  if (held === undefined) return deferNow("ledger lock is unusable or busy");
  try {
    work();
  } finally {
    try {
      held.release();
    } catch {
      // closing the connection dropped the lock
    }
  }
}

export { checkHoldOwnership, needsCreateCheck, prepareLedgerDir, resolveLedgerDir };

/** `DECISION_BYTES` in orch_ledger.py: where an active ledger rotates unless the assets say else. */
export const ROTATE_BYTES = 2 * 1024 * 1024;
const ID = pythonRegex(String.raw`^[A-Za-z0-9._-]{1,128}\Z`);
const ARCHIVE = pythonRegex(String.raw`^\.archive-[0-9]{16}\Z`);
const WRITABLE = constants.R_OK | constants.W_OK;

/** Open without following a link and never blocking; modes follow the umask as Python's `a+`. */
const OPEN = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;

type Env = Readonly<Record<string, string | undefined>>;
/** The permanent lock database Python's writers hold beside the ledger they append to. The index
 *  store takes `<ledger>.lock.sqlite` while a Python writer holds this one, so the names differ. */
export const LEDGER_LOCK = ".write.lock.sqlite";

/** A failure after the first byte was attempted: the row may exist, so it is never a `defer`. */
export class AppendFailed extends Error {}

export type PreparedHostId = { readonly value: string | undefined; readonly ensure: () => string };

function readHostValue(path: string): string | undefined {
  const text = textOf(readBounded(path, 256), 256);
  const value = text?.endsWith("\n") === true ? text.slice(0, -1) : text;
  return value !== undefined && ID.test(value) ? value : undefined;
}

const readExistingHostId = (path: string): string =>
  readHostValue(path) ?? deferNow("host id needs Python");

function writeAllBytes(fd: number, bytes: Buffer): void {
  for (let at = 0; at < bytes.length;) {
    const done = writeSync(fd, bytes, at);
    if (done <= 0) throw new Error("write returned no progress");
    at += done;
  }
}

function writeTempHostId(dir: string, candidate: string): string {
  const tag = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  const temp = join(dir, `.host-id-${tag}`);
  const fd = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeAllBytes(fd, Buffer.from(`${candidate}\n`, "utf8"));
    fsyncSync(fd);
  } finally {
    release(fd);
  }
  return temp;
}

function ensureHostIdAt(path: string): string {
  if (!isAbsent(path)) return readExistingHostId(path);
  const flock = checkHostIdCreatable(path);
  const dir = dirname(path);
  markWrite(path);
  ensureDirs(dir, 0o700);
  const temp = writeTempHostId(dir, crypto.randomUUID().replaceAll("-", ""));
  let moved = false;
  let failure: unknown;
  try {
    moved = moveHostIdLocked(flock, path, temp);
  } catch (error) {
    failure = error;
  }
  try {
    // Still here when another process created the id first: that call records it.
    unlinkSync(temp);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") failure ??= error;
    else if (moved) recordOutput(path);
  }
  if (failure !== undefined || !moved) throw new AppendFailed("creating the host id failed");
  return (
    readHostValue(path) ??
    (() => {
      throw new AppendFailed("host id is unavailable after creation");
    })()
  );
}

/** Read an existing host id from `AO_HOST_ID` or disk without creating one or calling `flock`. */
export function readExistingHostIdValue(env: Env): string {
  const forced = env.AO_HOST_ID ?? "";
  if (forced !== "") return ID.test(forced) ? forced : deferNow("host id needs Python");
  const path = hostIdPath(env);
  if (isAbsent(path)) return deferNow("host id needs Python");
  return readExistingHostId(path);
}

export function prepareHostId(env: Env): PreparedHostId {
  const forced = env.AO_HOST_ID ?? "";
  if (forced !== "") {
    if (!ID.test(forced)) return deferNow("host id needs Python");
    return { value: forced, ensure: () => forced };
  }
  const path = hostIdPath(env);
  if (!isAbsent(path)) {
    const value = readExistingHostId(path);
    return { value, ensure: () => value };
  }
  checkHostIdCreatable(path);
  return { value: undefined, ensure: () => ensureHostIdAt(path) };
}

export function hostLine(env: Env, makeLine: (host: string) => string): string | (() => string) {
  const host = prepareHostId(env);
  if (host.value !== undefined) return makeLine(host.value);
  const marker = crypto.randomUUID().replaceAll("-", "");
  const line = makeLine(marker);
  const needle = `"host_id":"${marker}"`;
  return () => line.replaceAll(needle, `"host_id":"${host.ensure()}"`);
}

function exists(path: string, appending = false): boolean {
  if (isAbsent(path)) return false;
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found?.isFile() === false) deferNow("ledger path is not a regular file");
  if (appending && found && needsCreateCheck(path, found.uid))
    deferNow("ledger needs Python create check");
  return found !== undefined;
}

/** A ledger that is gone since it was found is being rotated by another writer, which is no surprise. */
function allow(path: string, mode: number): void {
  try {
    accessSync(path, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") deferNow("ledger path is not writable");
  }
}

/** Rollup files beside `real`: only Python reads or extends a ledger that retention has compacted. */
export const rolledUp = (real: string): boolean =>
  isAbsent(dirname(real)) ? false : suffixesOf(real).some((suffix) => suffix.startsWith(".rollup"));

function requireSingle(real: string): void {
  if (!isAbsent(real + ".order") || !isAbsent(real + ".usage.jsonl"))
    deferNow("split or ordered ledger");
}

/** An archive name `segment_names` may ask to repair. */
export const hasOddArchive = (real: string): boolean =>
  suffixesOf(real).some((suffix) => suffix.startsWith(".archive-") && !ARCHIVE.test(suffix));

/**
 * Everything Python reads before its first write; any surprise defers while nothing is written. A
 * ledger due to rotate is a surprise unless the caller `rotates`.
 */
export function ledgerPath(ledger: string, rotates = false): string {
  const { realDir: folder, missing } = resolveLedgerDir(dirname(ledger));
  const real = join(folder, basename(ledger));
  if (missing) return real;
  const found = exists(real, true);
  requireSingle(real);
  if (!rotates && (lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= ROTATE_BYTES)
    deferNow("ledger needs rotation");
  if (found) allow(real, WRITABLE);
  const locked = exists(real + LEDGER_LOCK);
  if (locked) allow(real + LEDGER_LOCK, WRITABLE);
  if (!found || !locked) allow(folder, constants.R_OK | constants.W_OK | constants.X_OK);
  return real;
}

/** Every check of an append that can defer, for a writer that creates the ledger folder next. */
export function appendPreflight(real: string): void {
  // SQLite needs room for `-journal` after the write lock's path and file name.
  const lock = real + LEDGER_LOCK;
  if (Buffer.byteLength(lock) > 504 || Buffer.byteLength(basename(lock)) > 247)
    deferNow("ledger name is too long for its write lock");
  ledgerPath(real, true);
}

/** Only ENOENT permits a marked create. Check the returned descriptor in either case. */
function openPlain(path: string, flags = OPEN): number {
  let fd = -1;
  try {
    fd = openSync(path, flags, 0o666);
    const info = fstatSync(fd);
    if (info.isFile() && (flags !== OPEN || !needsCreateCheck(path, info.uid))) return fd;
  } catch (error) {
    if (fd < 0 && flags === OPEN && (error as NodeJS.ErrnoException).code === "ENOENT") {
      markWrite(path);
      return openPlain(path, OPEN | constants.O_CREAT);
    }
  }
  if (fd >= 0) closeSync(fd);
  return deferNow("ledger path is not a plain file");
}

/**
 * Runs `work` under the writers' lock of `real`. A lock that is unusable or busy defers before any
 * write, and a release that fails is ignored: the row may be on disk, so it cannot end in a retry.
 */
export function withLedgerLock<T>(real: string, work: () => T): T {
  let held: ReturnType<typeof holdLockDb>;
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

/**
 * `_rotate_locked`: the full ledger `fd` becomes the next numbered archive and an empty one takes its
 * name. The caller holds the writers' lock. A failure can defer internally, but the write guard
 * blocks fallback once the rename is attempted.
 */
function rotate(real: string, fd: number): number {
  const last = Number(archivesOf(real).at(-1)?.slice(-16) ?? 0);
  if (last >= Number.MAX_SAFE_INTEGER) deferNow("archive number needs Python");
  fsyncSync(fd);
  const archive = `${real}.archive-${String(last + 1).padStart(16, "0")}`;
  markWrite(archive);
  renameSync(real, archive);
  syncDirectory(dirname(real));
  const next = openPlain(real);
  release(fd);
  return next;
}

/** The ledger, opened under the lock. While it holds no row its directory entry may not be durable
 *  (just created, or left empty by a writer that never synced): sync it before the lock is released. */
function openLedger(
  real: string,
  durable: boolean,
  rotateAt: number | undefined,
  checkOwner = false,
): number {
  requireSingle(real);
  let fd = openPlain(real);
  try {
    if (checkOwner) checkFdOwner(fd);
    const limit = rotateAt ?? ROTATE_BYTES;
    if (limit > 0 && fstatSync(fd).size >= limit) {
      fd = rotateAt === undefined ? deferNow("ledger needs rotation") : rotate(real, fd);
      if (checkOwner) checkFdOwner(fd);
    }
    if (fstatSync(fd).size === 0 && durable) syncDirectory(dirname(real));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** `_ledger_writer`: repair a missing newline, then one append; from here on a failure is loud. */
function writeRow(fd: number, line: string, path: string): void {
  const size = fstatSync(fd).size;
  const last = Buffer.alloc(1);
  const broken = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  const bytes = Buffer.from((broken ? "\n" : "") + line);
  markWrite(path);
  try {
    writeAllBytes(fd, bytes);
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
 * the first byte a failure can defer, but a marked create or rename blocks fallback. `guard` runs
 * under the lock before the ledger is opened (Python's `validate_effect` in `commit`); what it
 * throws leaves the ledger untouched. `ready` runs once the ledger is open, after every check that
 * defers and right before the first byte. A ledger of `rotateAt` bytes or more is archived first (0
 * never rotates); without `rotateAt`, one due to rotate at the default size defers.
 */
function resolveLine(lineOf: string | (() => string)): string {
  if (typeof lineOf !== "function") return lineOf;
  try {
    return lineOf();
  } catch (error) {
    throw error instanceof AppendFailed
      ? error
      : new AppendFailed(`preparing the row failed: ${(error as Error).message}`);
  }
}

function syncAndRelease(fd: number, durable: boolean): void {
  try {
    if (durable) fsyncSync(fd);
  } catch (error) {
    throw new AppendFailed(`syncing the row failed: ${(error as Error).message}`);
  } finally {
    release(fd);
  }
}

/**
 * Like `appendLine`, except `decide` runs under the writers' lock before opening the ledger and
 * returns the row to append or `undefined` to skip without modifying the ledger.
 */
export function appendLocked(
  real: string,
  durable: boolean,
  decide: () => string | (() => string) | undefined,
  guard?: () => void,
  rotateAt?: number,
): boolean {
  if (isAbsent(dirname(real))) {
    guard?.();
    prepareLedgerDir(real);
  }
  const fd = withLedgerLock(real, () => {
    guard?.();
    const lineOf = decide();
    if (lineOf === undefined) return undefined;
    const opened = openLedger(real, durable, rotateAt);
    try {
      writeRow(opened, resolveLine(lineOf), real);
      return opened;
    } catch (error) {
      release(opened);
      throw error;
    }
  });
  if (fd === undefined) return false;
  syncAndRelease(fd, durable);
  return true;
}

export function appendLine(
  real: string,
  lineOf: string | (() => string),
  durable: boolean,
  guard?: () => void,
  ready?: () => void,
  rotateAt?: number,
  options?: { checkOwner?: boolean; lockHeld?: boolean },
): void {
  if (isAbsent(dirname(real))) {
    guard?.();
    prepareLedgerDir(real);
  }
  const run = () => {
    guard?.();
    const opened = openLedger(real, durable, rotateAt, options?.checkOwner === true);
    try {
      ready?.();
      writeRow(opened, resolveLine(lineOf), real);
      return opened;
    } catch (error) {
      release(opened);
      throw error;
    }
  };
  const fd = options?.lockHeld === true ? run() : withLedgerLock(real, run);
  syncAndRelease(fd, durable);
}

/**
 * Best-effort batch append under the writers' lock matching `_write_rows(..., paired=False)` and
 * `_append_quality_claims`: re-checks rotation between rows when `rotateAt > 0` and returns false
 * on any failure (including partial writes / `EFBIG` / `ENOSPC` / `EDQUOT`) so the caller prints
 * its warning note, keeps its recovery output, and exits 0 without deferring.
 */
export function appendBestEffort(real: string, linesOf: () => string[], rotateAt: number): boolean {
  let held: ReturnType<typeof holdLockDb> | undefined;
  let fd: number | undefined;
  try {
    held = holdLockDb(real + LEDGER_LOCK);
    const lines = linesOf();
    if (lines.length === 0) return true;
    if (rotateAt <= 0) {
      fd = openLedger(real, false, 0);
      writeRow(fd, lines.join(""), real);
      return true;
    }
    for (let at = 0; at < lines.length; at++) {
      fd = openLedger(real, false, rotateAt);
      writeRow(fd, lines[at] ?? "", real);
      let size = fstatSync(fd).size;
      while (size < rotateAt && at + 1 < lines.length) {
        const next = lines[++at] ?? "";
        writeRow(fd, next, real);
        size += Buffer.byteLength(next, "utf8");
      }
      release(fd);
      fd = undefined;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) release(fd);
    try {
      held?.release();
    } catch {
      // closing the connection dropped the lock
    }
  }
}
