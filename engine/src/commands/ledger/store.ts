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
  renameSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import type { LockDbHandle } from "../../index-store/locks.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readBounded, textOf } from "../ops/files.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

/** `DECISION_BYTES` in orch_ledger.py: where an active ledger rotates unless the assets say else. */
export const ROTATE_BYTES = 2 * 1024 * 1024;
/** The most bytes of archives and active ledger one command reads; Python reads a larger ledger. */
const READ_BYTES = 32 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const ARCHIVE = pythonRegex(String.raw`^\.archive-[0-9]{16}\Z`);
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
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found?.isFile() === false) deferNow("ledger path is not a regular file");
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

/** What follows the ledger's own name in every file beside it, such as `.order`. */
const suffixesOf = (real: string): string[] =>
  readdirSync(dirname(real))
    .filter((entry) => entry.startsWith(`${basename(real)}.`))
    .map((entry) => entry.slice(basename(real).length));

/** Rollup files beside `real`: only Python reads or extends a ledger that retention has compacted. */
export const rolledUp = (real: string): boolean =>
  suffixesOf(real).some((suffix) => suffix.startsWith(".rollup"));

function requireSingle(real: string): void {
  if (!isAbsent(real + ".order") || !isAbsent(real + ".usage.jsonl"))
    deferNow("split or ordered ledger");
}

/** `_ledger_archives` without a rollup: the numbered archives, oldest first; other names are not segments. */
function archivesOf(real: string): string[] {
  if (rolledUp(real)) deferNow("rotated ledger segments");
  return suffixesOf(real)
    .filter((suffix) => ARCHIVE.test(suffix))
    .sort()
    .map((suffix) => real + suffix);
}

/** An archive name `segment_names` may ask to repair. */
export const hasOddArchive = (real: string): boolean =>
  suffixesOf(real).some((suffix) => suffix.startsWith(".archive-") && !ARCHIVE.test(suffix));

/**
 * Everything Python reads before its first write; any surprise defers while nothing is written. A
 * ledger due to rotate is a surprise unless the caller `rotates`.
 */
export function ledgerPath(ledger: string, rotates = false): string {
  const folder = realpathSync(dirname(ledger));
  const real = join(folder, basename(ledger));
  const found = exists(real);
  requireSingle(real);
  if (!rotates && (lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= ROTATE_BYTES)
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

/** A segment opened without following a link or blocking; `undefined` when it does not exist. */
function openSegment(path: string): number | undefined {
  try {
    return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? undefined
      : deferNow("ledger unreadable");
  }
}

function readSegment(fd: number, budget: number): { text: string; size: number } {
  if (!fstatSync(fd).isFile()) deferNow("ledger segment is not a plain file");
  const chunks: Buffer[] = [];
  let size = 0;
  // Another writer may append meanwhile, so the bytes read decide, not the size at the start.
  for (;;) {
    const chunk = Buffer.alloc(Math.min(CHUNK, budget + 1 - size));
    const read = readSync(fd, chunk, 0, chunk.length, null);
    if (read === 0) break;
    size += read;
    if (size > budget) deferNow("ledger is too large to read");
    chunks.push(chunk.subarray(0, read));
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    Buffer.concat(chunks),
  );
  if (text.includes("\r")) deferNow("ledger has carriage returns");
  return { text, size };
}

/**
 * `_ledger_snapshot` and `_ledger_lines`: the text of each archive, oldest first, then of the active
 * file. The active file is opened before the archives are listed and must still have its name after
 * that, so a rotation in between can neither hide a segment nor repeat one: it defers. Takes no lock
 * and writes nothing.
 */
export function ledgerSegments(real: string): string[] {
  requireSingle(real);
  const active = openSegment(real);
  try {
    const archives = archivesOf(real);
    const named = lstatSync(real, { throwIfNoEntry: false });
    const opened = active === undefined ? undefined : fstatSync(active);
    if (named?.ino !== opened?.ino || named?.dev !== opened?.dev)
      deferNow("ledger rotated while reading");
    let budget = READ_BYTES;
    const take = (fd: number): string => {
      const { text, size } = readSegment(fd, budget);
      budget -= size;
      return text;
    };
    const texts = archives.map((archive) => {
      const fd = openSegment(archive) ?? deferNow("ledger archive is gone");
      try {
        return take(fd);
      } finally {
        closeSync(fd);
      }
    });
    return active === undefined ? texts : [...texts, take(active)];
  } finally {
    if (active !== undefined) closeSync(active);
  }
}

/**
 * Defers unless Python could take the writers' lock of `real` as it is: a private, intact lock
 * database that no transaction is changing. Opened immutable, it is neither locked nor written.
 */
export function requireLockDb(real: string): void {
  const path = real + LEDGER_LOCK;
  const info = lstatSync(path);
  const usable = info.isFile() && (info.mode & 0o677) === 0o600 && info.nlink === 1;
  if (!usable || ["-journal", "-wal", "-shm"].some((suffix) => !isAbsent(path + suffix)))
    deferNow("ledger lock needs Python");
  // Python rewrites a header that names WAL mode; an immutable connection does not report it.
  const header = readBounded(path, 19);
  if (typeof header === "string" || header[18] !== 1 || header[19] !== 1)
    deferNow("ledger lock needs Python");
  const uri = pathToFileURL(path);
  uri.searchParams.set("immutable", "1");
  const db = new DatabaseSync(uri.href, { readOnly: true });
  try {
    const ids = db.prepare("SELECT id FROM guard").all();
    if (
      db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
      ids.length !== 1 ||
      ids[0]?.id !== 1
    )
      deferNow("ledger lock needs Python");
  } finally {
    db.close();
  }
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

/**
 * `_rotate_locked`: the full ledger `fd` becomes the next numbered archive and an empty one takes its
 * name. The caller holds the writers' lock. A failure defers: no row is written yet, and Python goes
 * on from either side of the rename.
 */
function rotate(real: string, fd: number): number {
  const last = Number(archivesOf(real).at(-1)?.slice(-16) ?? 0);
  if (last >= Number.MAX_SAFE_INTEGER) deferNow("archive number needs Python");
  fsyncSync(fd);
  renameSync(real, `${real}.archive-${String(last + 1).padStart(16, "0")}`);
  syncDirectory(dirname(real));
  const next = openPlain(real);
  release(fd);
  return next;
}

/** The ledger, opened under the lock. While it holds no row its directory entry may not be durable
 *  (just created, or left empty by a writer that never synced): sync it before the lock is released. */
function openLedger(real: string, durable: boolean, rotateAt: number | undefined): number {
  requireSingle(real);
  let fd = openPlain(real);
  try {
    const limit = rotateAt ?? ROTATE_BYTES;
    if (limit > 0 && fstatSync(fd).size >= limit)
      fd = rotateAt === undefined ? deferNow("ledger needs rotation") : rotate(real, fd);
    if (fstatSync(fd).size === 0 && durable) syncDirectory(dirname(real));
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
 * defers and right before the first byte. A ledger of `rotateAt` bytes or more is archived first (0
 * never rotates); without `rotateAt`, one due to rotate at the default size defers.
 */
export function appendLine(
  real: string,
  line: string,
  durable: boolean,
  guard?: () => void,
  ready?: () => void,
  rotateAt?: number,
): void {
  const fd = withLedgerLock(real, () => {
    guard?.();
    const opened = openLedger(real, durable, rotateAt);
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
