import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { stringifyJsonAscii } from "../../core/json-ascii.ts";
import { strip } from "../../core/yaml.ts";
import { aheadOfBatch, markWrite, recordOutput, syncMode } from "../../slice-router/wrote.ts";
import {
  countLockChange,
  deferOnUnsafeLock,
  holdLockDb,
  requireFreshLock,
} from "../shared/lock-db.ts";
import { Deferral, deferNow } from "../shared/result.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";
import {
  checkHostIdCreatable,
  ensureDirs,
  hostIdPath,
  moveHostIdLocked,
  needsCreateCheck,
  prepareLedgerDir,
  resolveLedgerDir,
} from "./host-dir.ts";
import { nextArchive } from "./rotate-segment.ts";

export { escapeJsonAscii, rowLine, stringifyJsonAscii } from "../../core/json-ascii.ts";
export { needsCreateCheck, prepareLedgerDir, resolveLedgerDir };
export { hasOddArchive, rolledUp } from "./rotate-segment.ts";

/** `DECISION_BYTES` in orch_ledger.py: where an active ledger rotates unless the assets say else. */
export const ROTATE_BYTES = 2 * 1024 * 1024;
const HOST_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const WRITABLE = constants.R_OK | constants.W_OK;

/** Open without following a link and never blocking; modes follow the umask as Python's `a+`. */
const OPEN = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;

type Env = Readonly<Record<string, string | undefined>>;
/** The permanent lock database Python's writers hold beside the ledger they append to. The index
 *  store takes `<ledger>.lock.sqlite` while a Python writer holds this one, so the names differ. */
export const LEDGER_LOCK = ".write.lock.sqlite";

/** `log` judges its writers' lock before it makes anything, so an unsafe one leaves the tree alone. */
export const requireSafeWriteLock = ({ real }: { real: string }): void =>
  deferOnUnsafeLock(real + LEDGER_LOCK);

/** A failure after the first byte was attempted: the row may exist, so it is never a `defer`. */
export class AppendFailed extends Error {}

export type PreparedHostId = { readonly value: string | undefined; readonly ensure: () => string };

function readHostValue(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return undefined;
    const text = HOST_UTF8.decode(readFileSync(fd)).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
    const value = strip(text);
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) release(fd);
  }
}

const readExistingHostId = (path: string): string =>
  readHostValue(path) ?? deferNow("host id needs Python");

export function writeAllBytes(fd: number, bytes: Buffer): void {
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
  if (forced !== "") return forced;
  const path = hostIdPath(env);
  if (isAbsent(path)) return deferNow("host id needs Python");
  return readExistingHostId(path);
}

export function prepareHostId(env: Env): PreparedHostId {
  const forced = env.AO_HOST_ID ?? "";
  if (forced !== "") return { value: forced, ensure: () => forced };
  const path = hostIdPath(env);
  if (!isAbsent(path)) {
    const value = readExistingHostId(path);
    return { value, ensure: () => value };
  }
  checkHostIdCreatable(path);
  return { value: undefined, ensure: () => ensureHostIdAt(path) };
}

/** Resolve a prepared row's ASCII marker without replacement-string substitutions. */
export function replaceHostMarker(line: string, marker: string, host: string): string {
  const field = `"host_id":${stringifyJsonAscii(host)}`;
  return line.replaceAll(`"host_id":${stringifyJsonAscii(marker)}`, () => field);
}

export function hostLine(env: Env, makeLine: (host: string) => string): string | (() => string) {
  const host = prepareHostId(env);
  if (host.value !== undefined) return makeLine(host.value);
  const marker = crypto.randomUUID().replaceAll("-", "");
  const line = makeLine(marker);
  return () => replaceHostMarker(line, marker, host.ensure());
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
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Deferral("ledger path is not writable", { cause: error });
  }
}

function requireSingle(real: string): void {
  if (!isAbsent(real + ".order") || !isAbsent(real + ".usage.jsonl"))
    deferNow("split or ordered ledger");
}

/**
 * Everything Python reads before its first write; any surprise defers while nothing is written. A
 * ledger due to rotate is a surprise unless the caller `rotates`.
 */
export function ledgerPath(ledger: string, rotates = false, ordered = false): string {
  const { realDir: folder, missing } = resolveLedgerDir(dirname(ledger));
  const real = ordered ? realPathOf(ledger) : join(folder, basename(ledger));
  if (missing) return real;
  const found = exists(real, true);
  if (!ordered) requireSingle(real);
  if (!rotates && (lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= ROTATE_BYTES)
    deferNow("ledger needs rotation");
  if (found) allow(real, WRITABLE);
  const locked = exists(real + LEDGER_LOCK);
  if (locked) allow(real + LEDGER_LOCK, WRITABLE);
  if (!found || !locked) allow(folder, constants.R_OK | constants.W_OK | constants.X_OK);
  return real;
}

/** Every check of an append that can defer, for a writer that creates the ledger folder next. */
export function appendPreflight(real: string, rotateAt?: number): void {
  // SQLite needs room for `-journal` after the write lock's path and file name.
  const lock = real + LEDGER_LOCK;
  if (Buffer.byteLength(lock) > 504 || Buffer.byteLength(basename(lock)) > 247)
    deferNow("ledger name is too long for its write lock");
  ledgerPath(real, true);
  if (
    rotateAt !== undefined &&
    rotateAt > 0 &&
    (lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt
  ) {
    allow(dirname(real), constants.R_OK | constants.W_OK | constants.X_OK);
    nextArchive(real);
  }
}

/** An earlier row of the batch may create the ledger or fill it, so this one may have to rotate it. */
function requireBatchTarget(real: string): void {
  requireFreshLock(real + LEDGER_LOCK);
  allow(dirname(real), constants.R_OK | constants.W_OK | constants.X_OK);
  const mask = process.umask(0o077);
  process.umask(mask);
  if ((mask & 0o700) !== 0) deferNow("the umask hides a new ledger from its owner");
}

/** Only ENOENT permits a marked create. Check the returned descriptor in either case. */
function openPlain(path: string, flags = OPEN, changed?: () => void): number {
  let fd = -1;
  try {
    fd = openSync(path, flags, 0o666);
    if (flags !== OPEN) changed?.();
    const info = fstatSync(fd);
    if (info.isFile() && (flags !== OPEN || !needsCreateCheck(path, info.uid))) return fd;
  } catch (error) {
    if (fd < 0 && flags === OPEN && (error as NodeJS.ErrnoException).code === "ENOENT") {
      markWrite(path);
      return openPlain(path, OPEN | constants.O_CREAT, changed);
    }
    if (fd >= 0) release(fd);
    throw new Deferral("ledger path is not a plain file", { cause: error });
  }
  if (fd >= 0) closeSync(fd);
  return deferNow("ledger path is not a plain file");
}

/** An optional acquisition port for a caller that already owns the command's wait budget. */
export interface LedgerLock {
  lock<T>(path: string, work: () => T): T;
}

/**
 * Runs `work` under the writers' lock of `real`. A lock that is unusable or busy defers before any
 * write by default. A supplied lock port reports failures and spends its own wait budget.
 */
export function withLedgerLock<T>(real: string, work: () => T, locks?: LedgerLock): T {
  if (locks !== undefined) return locks.lock(real + LEDGER_LOCK, work);
  return countLockChange(real + LEDGER_LOCK, () => holdingLedgerLock(real, work));
}

function holdingLedgerLock<T>(real: string, work: () => T): T {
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

const dirSyncMarker = (real: string): string => real + ".dir-sync-pending";
const hasDirSyncMarker = (real: string): boolean =>
  lstatSync(dirSyncMarker(real), { throwIfNoEntry: false }) !== undefined;
function clearDirSyncMarker(real: string): void {
  try {
    unlinkSync(dirSyncMarker(real));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
function syncLedgerDir(real: string, durable: boolean): void {
  try {
    syncDirectory(dirname(real));
  } catch (error) {
    // Keyed durable barrier reports the failure after writing the completed receipt;
    // leave an obligation marker so the next durable write also retries the dir sync.
    if (syncMode() !== "all") throw error;
    try {
      const fd = openSync(
        dirSyncMarker(real),
        constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      closeSync(fd);
    } catch {
      throw error;
    }
    return;
  }
  if (durable) clearDirSyncMarker(real);
}

/**
 * `_rotate_locked`: the full ledger `fd` becomes the next numbered archive and an empty one takes its
 * name. The caller holds the writers' lock. A failure can defer internally, but the write guard
 * blocks fallback once the rename is attempted.
 */
export function archiveLedger(
  real: string,
  fd: number,
  durable: boolean,
  changed?: () => void,
): void {
  const archive = nextArchive(real);
  fsyncSync(fd);
  markWrite(archive);
  renameSync(real, archive);
  changed?.();
  syncLedgerDir(real, durable);
}
function rotate(real: string, fd: number, durable: boolean, changed?: () => void): number {
  archiveLedger(real, fd, durable, changed);
  const next = openPlain(real, OPEN, changed);
  release(fd);
  return next;
}

/** The ledger, opened under the lock. While it holds no row its directory entry may not be durable
 *  (just created, or left empty by a writer that never synced): sync it before the lock is released. */
function openLedger(real: string, durable: boolean, rotateAt: number): number {
  requireSingle(real);
  return openStream(real, durable, rotateAt);
}
export function openStream(
  real: string,
  durable: boolean,
  rotateAt: number,
  changed?: () => void,
): number {
  let fd = openPlain(real, OPEN, changed);
  try {
    if (rotateAt > 0 && fstatSync(fd).size >= rotateAt) fd = rotate(real, fd, durable, changed);
    if (durable) {
      const marked = hasDirSyncMarker(real);
      if (marked) markWrite(real);
      if (fstatSync(fd).size === 0 || marked) syncLedgerDir(real, true);
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** `_ledger_writer`: repair a missing newline, then one append; from here on a failure is loud. */
export function writeRow(fd: number, line: string, path: string): void {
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
 * never rotates).
 */
export function resolveLine(lineOf: string | (() => string)): string {
  if (typeof lineOf !== "function") return lineOf;
  try {
    return lineOf();
  } catch (error) {
    throw error instanceof AppendFailed
      ? error
      : new AppendFailed(`preparing the row failed: ${(error as Error).message}`);
  }
}

export function syncAndRelease(fd: number, durable: boolean): void {
  try {
    if (durable && syncMode() === "none") fsyncSync(fd);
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
  guard: (() => void) | undefined,
  rotateAt: number,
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
  guard: (() => void) | undefined,
  ready: (() => void) | undefined,
  rotateAt: number,
  locks?: LedgerLock,
  skip?: () => void,
): void {
  if (aheadOfBatch()) requireBatchTarget(real);
  if (isAbsent(dirname(real))) {
    guard?.();
    prepareLedgerDir(real);
  }
  const fd = withLedgerLock(
    real,
    () => {
      if (skip !== undefined) requireSingle(real);
      skip?.();
      guard?.();
      const opened = openLedger(real, durable, rotateAt);
      try {
        ready?.();
        writeRow(opened, resolveLine(lineOf), real);
        return opened;
      } catch (error) {
        release(opened);
        throw error;
      }
    },
    locks,
  );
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

/** Under the target lock, check the same flags as openPlain without creating a stream. */
export function validateStream(path: string, limit: number): void {
  if (!exists(path, true)) {
    allow(dirname(path), constants.W_OK | constants.X_OK);
    return;
  }
  let fd: number;
  try {
    fd = openSync(path, OPEN);
  } catch (error) {
    throw new Deferral("ledger destination needs Python", { cause: error });
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || needsCreateCheck(path, info.uid)) deferNow("ledger is not a plain file");
    if (limit > 0 && info.size >= limit) nextArchive(path);
  } finally {
    release(fd);
  }
}
