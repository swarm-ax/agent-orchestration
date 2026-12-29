import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { basename } from "node:path";

import {
  acquireLockDb,
  busy,
  deadline,
  type LockDbHandle,
  type Settings,
} from "../../index-store/locks.ts";
import { countEffect, markLock, rehearsing, runsInBatch } from "../../slice-router/wrote.ts";
import { Defer } from "../review/report-text.ts";
import { deferNow } from "./result.ts";

/** Python's `_sqlite_lock` waits the same 30 s and backs off by the same 1 to 10 ms (jitter in µs). */
const WAIT: Settings = { timeout: 30_000, min: 1_000, max: 10_000 };

export const SIDECARS = ["-journal", "-wal", "-shm"];

/** SQLite cannot name the sidecars of a lock this long, but the lock file itself can be created. */
const lockPathTooLong = (lock: string): boolean =>
  Buffer.byteLength(lock) > 504 || Buffer.byteLength(basename(lock)) > 255 - 8;

export function retroLockPath(real: string): string {
  const lock = `${real}.retro.lock.sqlite`;
  if (lockPathTooLong(lock)) deferNow("retro lock path too long");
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

/**
 * The permanent lock as Python and the engine both make it: 8192 bytes, always the same but for
 * SQLite's change counters (24-27, 92-95) and its version (96-99).
 */
const FRESH_LOCK = "79f7591ce4dd5bdae3785046284394df7f2fcd0d1756095e94a3b02cb5b15e4d";

/**
 * Defers unless the lock is absent, or is as both engines make it, with no sidecar in either case.
 * Judged without SQLite, which recovers a damaged or interrupted database as it opens it. Closing
 * the file drops the POSIX locks that this process holds on it: call it before taking the lock.
 */
export function requireFreshLock(path: string): void {
  const [info, ...sidecars] = ["", ...SIDECARS].map((suffix) =>
    lstatSync(path + suffix, { throwIfNoEntry: false }),
  );
  const alone = !lockPathTooLong(path) && sidecars.every((found) => found === undefined);
  if (alone && info === undefined) return;
  if (alone && info?.isFile() === true && info.size === 8192) {
    const bytes = readFileSync(path);
    bytes.fill(0, 24, 28);
    bytes.fill(0, 92, 100);
    if (createHash("sha256").update(bytes).digest("hex") === FRESH_LOCK) return;
  }
  deferNow("ledger lock needs Python");
}

/** Counts a change that `work` leaves in the lock or its sidecars, so its batch is not handed on. */
export function countLockChange<T>(path: string, work: () => T): T {
  if (!runsInBatch()) return work();
  const state = (): string =>
    ["", ...SIDECARS]
      .map((suffix) => {
        const info = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false });
        return info === undefined ? "" : String(info.ctimeNs);
      })
      .join();
  const before = state();
  try {
    return work();
  } finally {
    if (state() !== before) countEffect();
  }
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

/** A lock ahead of admission: the file is checked and not opened, so it has no connection. */
const assumed: LockDbHandle = {
  get db(): LockDbHandle["db"] {
    throw new Error("an assumed lock has no connection");
  },
  journalMode: "delete",
  sqliteVersion: 0,
  release: () => undefined,
};

/** The exclusive lock Python's `_sqlite_lock` (orch_ledger.py) takes on the same permanent file. */
export function holdLockDb(
  path: string,
  wait: Settings = WAIT,
  onEffect?: () => void,
): LockDbHandle {
  markLock();
  requireSafeLock(path);
  if (rehearsing()) return assumed;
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
  if (rehearsing()) return assumed;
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
