import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import type { PyObject } from "../landing/forge/py-json.ts";
import { updateCache } from "../plans/forge-file.ts";
import { SIDECARS, unsafeLock } from "../shared/lock-db.ts";
import { Deferral, deferNow } from "../shared/result.ts";

export function admitForgeLock(path: string): void {
  const reason = "forge cache lock needs Python";
  if (
    unsafeLock(path) ||
    SIDECARS.some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }))
  )
    deferNow(reason);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.size === 0) return;
  // immutable mode reads the permanent lock schema without recovering a journal or taking locks.
  try {
    const db = new DatabaseSync(pathToFileURL(path).href + "?immutable=1", { readOnly: true });
    try {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0 && db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() === undefined)
        return;
      const rows = db.prepare("SELECT id FROM guard").all();
      if (version === 1 && rows.length === 1 && rows[0]?.id === 1) return;
    } finally {
      db.close();
    }
  } catch {
    // A database the engine cannot inspect needs Python's lock and cache fallback.
  }
  deferNow(reason);
}

/** One locked best-effort cache update; returns false on lock busy or I/O failure. */
export function saveCacheBestEffort(
  path: string,
  change: (latest: PyObject) => PyObject | undefined,
): boolean {
  try {
    return updateCache(path, () => undefined, change);
  } catch (error) {
    if (error instanceof Deferral || (error instanceof Error && "code" in error)) return false;
    throw error;
  }
}
