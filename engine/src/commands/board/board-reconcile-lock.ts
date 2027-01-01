import { accessSync, constants, lstatSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import type { LockDbHandle } from "../../index-store/locks.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { sameItem } from "../landing/forge/py-value.ts";
import { replaceCache, updateCache } from "../plans/forge-file.ts";
import { holdLockDb, unsafeLock } from "../shared/lock-db.ts";
import { Deferral, deferNow } from "../shared/result.ts";

const reason = "forge cache lock needs Python";

/** What the report owes to the cache, where a failed lock or write changes Python's answer. */
type Stake = {
  /** Python reports each signature repository it could not store. */
  reports: boolean;
  /** A cached state answered; Python asks the forge when it cannot lock the cache. */
  reused: boolean;
  /** Something is to be stored. */
  staged: boolean;
};
export type BoardCache = {
  /** False when Python could not store anything either. */
  writable: boolean;
  commit: (merge: (latest: PyObject) => PyObject, rewriteRepos?: readonly string[]) => void;
  release: () => void;
};

/** Whether the lock file exists and holds a permanent lock; an unsafe or foreign one defers. */
function admitForgeLock(path: string): boolean {
  if (unsafeLock(path)) deferNow(reason);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.size === 0) return false;
  // immutable mode reads the permanent lock schema without recovering a journal or taking locks.
  try {
    const db = new DatabaseSync(pathToFileURL(path).href + "?immutable=1", { readOnly: true });
    try {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0 && db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() === undefined)
        return true;
      const rows = db.prepare("SELECT id FROM guard").all();
      if (version === 1 && rows.length === 1 && rows[0]?.id === 1) return true;
    } finally {
      db.close();
    }
  } catch {
    // A database the engine cannot inspect needs Python's lock and cache fallback.
  }
  return deferNow(reason);
}

function directoryWritable(dir: string): boolean {
  if (lstatSync(dir, { throwIfNoEntry: false }) === undefined) deferNow(reason);
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function takeLock(path: string): LockDbHandle | undefined {
  try {
    return holdLockDb(path);
  } catch {
    return undefined;
  }
}

/**
 * The cache as the report may rely on it, called after the forge reads and before the report. A
 * lock file that exists is held until `release`, so a busy one is known while the board can still
 * defer. An absent one is created by `commit`: a defer leaves no lock file behind.
 */
export function openBoardCache(path: string, willLock: boolean, stake: Stake): BoardCache {
  if (!willLock) return { writable: true, commit: () => undefined, release: () => undefined };
  const lockPath = path + ".lock.sqlite";
  const stored = admitForgeLock(lockPath);
  const writable = directoryWritable(dirname(path));
  const held = stored && stake.staged ? takeLock(lockPath) : undefined;
  const locks = stake.staged && stored ? held !== undefined : stored || writable;
  if (!(locks && writable)) {
    held?.release();
    if (stake.reports || (stake.reused && !locks))
      deferNow(writable ? "lock is unusable or busy" : reason);
    return { writable: false, commit: () => undefined, release: () => undefined };
  }
  return {
    writable: true,
    commit: (merge, rewriteRepos = []) => {
      const change = (latest: PyObject): PyObject | undefined => {
        const next = merge(latest);
        return rewriteRepos.some((repo) => next.has(repo)) || !sameItem(next, latest)
          ? next
          : undefined;
      };
      try {
        if (held === undefined) updateCache(path, () => undefined, change);
        else replaceCache(path, change);
      } catch (error) {
        // Python treats cache I/O failures as best effort.
        if (!(error instanceof Deferral) && !(error instanceof Error && "code" in error))
          throw error;
      }
    },
    release: () => held?.release(),
  };
}
