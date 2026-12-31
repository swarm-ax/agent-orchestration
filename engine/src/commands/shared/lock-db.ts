import { accessSync, constants, lstatSync } from "node:fs";
import { basename } from "node:path";

import {
  acquireLockDb,
  busy,
  deadline,
  readableLockDb,
  type LockDbHandle,
  type Settings,
} from "../../index-store/locks.ts";
import { aheadOfEffects, markLock } from "../../slice-router/wrote.ts";
import { Defer } from "../review/report-text.ts";
import { deferNow } from "./result.ts";

/** Python's `_sqlite_lock` waits the same 30 s and backs off by the same 1 to 10 ms (jitter in µs). */
const WAIT: Settings = { timeout: 30_000, min: 1_000, max: 10_000 };

export const SIDECARS = ["-journal", "-wal", "-shm"];

export function retroLockPath(real: string): string {
  const lock = `${real}.retro.lock.sqlite`;
  if (Buffer.byteLength(lock) > 504 || Buffer.byteLength(basename(lock)) > 255 - 8)
    deferNow("retro lock path too long");
  return lock;
}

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

/** Whether the lock at `path` can be taken once it is free, judged without a lock or a write. */
export function usableLockDb(path: string): boolean {
  const found = (suffix: string) => lstatSync(path + suffix, { throwIfNoEntry: false });
  if (unsafeLock(path)) return false;
  // Beside a sidecar the file is another writer's unfinished work, which only the lock can judge.
  return found("") === undefined || SIDECARS.some(found) || readableLockDb(path);
}

/** The exclusive lock Python's `_sqlite_lock` (orch_ledger.py) takes on the same permanent file. */
export function holdLockDb(
  path: string,
  wait: Settings = WAIT,
  onEffect?: () => void,
): LockDbHandle {
  if (aheadOfEffects() && !usableLockDb(path)) throw new Error("unusable lock database");
  markLock();
  requireSafeLock(path);
  const publish =
    onEffect === undefined
      ? undefined
      : {
          onEffect,
          beforeOpen: () => {
            const before = lstatSync(path);
            requireSafeLock(path);
            if (SIDECARS.some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false })))
              onEffect();
            return () => {
              const after = lstatSync(path);
              if (before.dev !== after.dev || before.ino !== after.ino)
                throw new Error("lock database was replaced while opening it");
              requireSafeLock(path);
            };
          },
        };
  return acquireLockDb(path, { limit: deadline(wait), journalMode: "delete", publish });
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
export function holdingLockDb<T>(path: string, work: () => T, onEffect?: () => void): T {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found !== undefined && !found.isFile()) deferNow("lock is not a regular file");
  let lock: LockDbHandle;
  try {
    lock = holdLockDb(path, undefined, onEffect);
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
