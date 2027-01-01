import { accessSync, constants, lstatSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import type { PyObject } from "../landing/forge/py-json.ts";
import { sameItem } from "../landing/forge/py-value.ts";
import { updateCache } from "../plans/forge-file.ts";
import { holdLockDb, unsafeLock } from "../shared/lock-db.ts";
import { Deferral, deferNow } from "../shared/result.ts";

const reason = "forge cache lock needs Python";

/** What the report owes to the cache, where a lock that never opens changes Python's answer. */
type Stake = {
  /** Python reports each signature repository it could not store. */
  reports: boolean;
  /** Whether the forge gives the states the board used: Python asks it when no lock opens. */
  confirmed: () => boolean;
  /** Something is to be stored. */
  staged: boolean;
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

function lockOpens(path: string): boolean {
  try {
    holdLockDb(path).release();
    return true;
  } catch {
    return false;
  }
}

/**
 * Called after the forge reads and before any effect, while the board can still defer. `locks` is
 * false when Python could not lock the cache either, `writable` when it could not replace it.
 */
export function admitBoardCache(path: string, stake: Stake): { locks: boolean; writable: boolean } {
  const lockPath = path + ".lock.sqlite";
  const stored = admitForgeLock(lockPath);
  const writable = directoryWritable(dirname(path));
  const locks = stored ? !stake.staged || lockOpens(lockPath) : writable;
  if (!locks && (stake.reports || !stake.confirmed()))
    deferNow(writable ? "lock is unusable or busy" : reason);
  return { locks, writable: locks && writable };
}

/**
 * One locked write of the staged changes, which never defers. Whether the cache holds them, and the
 * repositories of `repos` that Python would report as not stored.
 */
export function saveBoardCache(
  path: string,
  merge: (latest: PyObject) => PyObject,
  repos: readonly string[] = [],
): { stored: boolean; unwritten: readonly string[] } {
  let unwritten = repos;
  let stored = false;
  try {
    stored = updateCache(
      path,
      () => undefined,
      (latest) => {
        const next = merge(latest);
        unwritten = repos.filter((repo) => next.has(repo));
        return unwritten.length > 0 || !sameItem(next, latest) ? next : undefined;
      },
    );
  } catch (error) {
    // Python treats cache I/O failures as best effort.
    if (!(error instanceof Deferral) && !(error instanceof Error && "code" in error)) throw error;
  }
  return { stored, unwritten: stored ? [] : unwritten };
}
