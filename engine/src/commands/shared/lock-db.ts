import { accessSync, constants, lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import {
  acquireLockDb,
  busy,
  deadline,
  initLockGuard,
  retry,
  type LockDbHandle,
  type Settings,
} from "../../index-store/locks.ts";
import { markLock } from "../../slice-router/wrote.ts";
import { Defer } from "../review/report-text.ts";
import { deferNow } from "./result.ts";

/** Python's `_sqlite_lock` waits the same 30 s and backs off by the same 1 to 10 ms (jitter in µs). */
const WAIT: Settings = { timeout: 30_000, min: 1_000, max: 10_000 };

export const SIDECARS = ["-journal", "-wal", "-shm"];

/**
 * Python's `_open_lock_db` refusal, read-only: the database and its sidecars must each be a regular
 * 0600 file of ours with one link. A sidecar unlinked while it is read can report no link.
 */
export function unsafeLock(path: string, suffixes = ["", ...SIDECARS]): boolean {
  return suffixes.some((suffix) => {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (info === undefined || (suffix !== "" && info.isFile() && info.nlink === 0)) return false;
    const owned = info.uid === process.getuid?.() && info.nlink === 1;
    return !info.isFile() || (info.mode & 0o677) !== 0o600 || !owned;
  });
}

/** Call before `mkdirSync` or opening any lock, so that the defer leaves the tree as it was. */
export function deferOnUnsafeLock(path: string, suffixes?: string[]): void;
export function deferOnUnsafeLock(path: string, policy: "writable-file"): boolean;
export function deferOnUnsafeLock(
  path: string,
  policy?: string[] | "writable-file",
): boolean | void {
  if (policy === "writable-file") {
    const found = checkWritableLock(path);
    if (found !== undefined) return found;
  } else if (!unsafeLock(path, policy)) {
    return;
  }
  throw new Defer(
    policy === "writable-file"
      ? "lock is unsafe or not writable"
      : "Python names an unsafe lock sidecar",
  );
}

/** A legacy lock may use the caller's umask. Return false only when the name is absent. */
function checkWritableLock(path: string): boolean | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) return false;
  if (!info.isFile()) return undefined;
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
  } catch {
    return undefined;
  }
  return true;
}

function requireSafeLock(path: string): void {
  if (unsafeLock(path)) throw new Error("unsafe lock database");
}

/** The exclusive lock Python's `_sqlite_lock` (orch_ledger.py) takes on the same permanent file. */
export function holdLockDb(path: string, wait: Settings = WAIT): LockDbHandle {
  markLock();
  requireSafeLock(path);
  return acquireLockDb(path, { limit: deadline(wait), journalMode: "delete" });
}

/** One attempt at the same lock: `undefined` while another connection holds it. */
export function tryLockDb(path: string): LockDbHandle | undefined {
  markLock();
  requireSafeLock(path);
  try {
    return acquireLockDb(path, { journalMode: "delete" });
  } catch (error) {
    if (busy(error)) return undefined;
    throw error;
  }
}

/** \`work\` under the lock at \`path\`; a lock that is no plain file, unusable or busy defers. */
export function holdingLockDb<T>(path: string, work: () => T): T {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found !== undefined && !found.isFile()) deferNow("lock is not a regular file");
  let lock: LockDbHandle;
  try {
    lock = holdLockDb(path);
  } catch {
    return deferNow("lock is unusable or busy");
  }
  try {
    return work();
  } finally {
    try {
      lock.release();
    } catch {
      // closing the connection dropped the lock
    }
  }
}

/** A permanent retro lock, with no creation or initialization on the fallback path. */
export function holdingExistingLockDb<T>(path: string, work: () => T): T {
  if ((lstatSync(path, { throwIfNoEntry: false })?.size ?? 0) === 0) deferNow("no retro lock yet");
  deferOnUnsafeLock(path);
  if (SIDECARS.some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }) !== undefined))
    deferNow("existing lock has a sidecar");
  markLock();
  // mode=rw still refuses creation if the file disappears after the check above.
  const db = new DatabaseSync(`${pathToFileURL(path).href}?mode=rw`);
  try {
    retry(deadline(WAIT), () => db.exec("BEGIN IMMEDIATE"));
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete")
      deferNow("existing lock needs Python journal handling");
    initLockGuard(db, false);
    return work();
  } finally {
    db.close();
  }
}
