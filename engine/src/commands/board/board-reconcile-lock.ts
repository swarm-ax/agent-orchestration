import { accessSync, constants, lstatSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { pyDumps } from "../landing/forge/executable.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { updateCache } from "../plans/forge-file.ts";
import { holdingLockDb, holdLockDb, unsafeLock } from "../shared/lock-db.ts";
import { Deferral, deferNow } from "../shared/result.ts";
import { writeAtomic } from "./snapshot.ts";

const reason = "forge cache lock needs Python";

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

type Stake = { reports: boolean; confirmed: () => boolean; staged: boolean };

/** Called after forge reads and before any effect, while the board can still defer. */
export function admitBoardCache(path: string, stake: Stake): { locks: boolean; writable: boolean } {
  const ok = (fn: () => void): boolean => {
    try {
      return (fn(), true);
    } catch {
      return false;
    }
  };
  const lock = path + ".lock.sqlite";
  const stored = admitForgeLock(lock);
  if (lstatSync(dirname(path), { throwIfNoEntry: false }) === undefined) deferNow(reason);
  const writable = ok(() => accessSync(dirname(path), constants.W_OK | constants.X_OK));
  const locks = stored ? !stake.staged || ok(() => holdLockDb(lock).release()) : writable;
  if (!locks && (stake.reports || !stake.confirmed()))
    deferNow(writable ? "lock is unusable or busy" : reason);
  return { locks, writable: locks && writable };
}

/** One locked best-effort cache write; returns `written` when replaced, `stored: false` on failure. */
export function saveBoardCache(
  path: string,
  change: (latest: PyObject) => PyObject | undefined,
): { stored: boolean; written: PyObject | undefined } {
  let written: PyObject | undefined,
    stored = false;
  try {
    const apply = (l: PyObject) => (written = change(l));
    stored = updateCache(path, () => undefined, apply);
  } catch (error) {
    if (!(error instanceof Deferral) && !(error instanceof Error && "code" in error)) throw error;
  }
  return { stored, written: stored ? written : undefined };
}

/** Atomically replace the forge cache file with serialized `next`. */
export function writeBoardCache(path: string, next: PyObject): boolean {
  return writeAtomic(path, `${pyDumps(next)}\n`);
}

/** Runs `work` under the forge cache SQLite lock; returns false when the lock cannot be taken.
 * A `Deferral` thrown by `work` propagates so pre-write cache validation defers cleanly. */
export function lockBoardCache(path: string, work: () => void): boolean {
  const state = { locked: false };
  try {
    holdingLockDb(`${path}.lock.sqlite`, () => {
      state.locked = true;
      work();
    });
    return true;
  } catch (error) {
    if (state.locked) throw error;
    if (!(error instanceof Deferral) && !(error instanceof Error && "code" in error)) throw error;
    return false;
  }
}
