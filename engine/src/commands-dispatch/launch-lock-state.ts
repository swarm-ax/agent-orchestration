import { accessSync, constants, existsSync, lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { checkLockFile } from "../index-store/in-process-guards.ts";

/** Inspect the on-disk launch lock schema without running recovery or locking the database. */
export function readableLaunchLock(path: string): boolean {
  if (checkLockFile(path) !== null) return false;
  if (["-journal", "-wal", "-shm"].some((suffix) => existsSync(path + suffix))) return false;
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) return true;
  accessSync(path, constants.R_OK | constants.W_OK);
  if ((info.mode & 0o600) !== 0o600) return false;
  if (info.size === 0) return true;
  const db = new DatabaseSync(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true });
  try {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0) return db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() === undefined;
    if (version !== 1) return false;
    const rows = db.prepare("SELECT id FROM guard").all();
    return rows.length === 1 && rows[0]?.id === 1;
  } finally {
    db.close();
  }
}
