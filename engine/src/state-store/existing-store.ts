// A writer for a store that already exists (#1634 r1 F2): opened read-write without creating the
// file, and checked at the running schema in WAL mode on the connection that then writes, so a file
// swapped after any earlier check is never created, migrated or switched to another journal.
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { STATE_STORE_SCHEMA_VERSION } from "./schema.ts";
import {
  assertSqliteVersion,
  DEFAULT_BUSY_TIMEOUT_MS,
  readSchemaVersion,
  runInTransaction,
  SchemaVersionError,
} from "./store.ts";
import type { StateStore } from "./store.ts";

/** Throws unless `path` exists and is in WAL mode at the running schema; nothing is written first. */
export function openExistingStore(path: string): StateStore {
  const url = pathToFileURL(path);
  url.searchParams.set("mode", "rw");
  const db = new DatabaseSync(url);
  try {
    assertSqliteVersion(db);
    db.exec(`PRAGMA busy_timeout=${DEFAULT_BUSY_TIMEOUT_MS}`);
    const journal = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (journal !== "wal") throw new Error(`State writer needs WAL (got ${String(journal)})`);
    const version = readSchemaVersion(db);
    if (version !== STATE_STORE_SCHEMA_VERSION)
      throw new SchemaVersionError(version, STATE_STORE_SCHEMA_VERSION);
    db.exec("PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON");
  } catch (error) {
    db.close();
    throw error;
  }
  const active = { value: false };
  return {
    db,
    path,
    tx: (fn) => runInTransaction(db, active, "BEGIN IMMEDIATE", fn),
    read: (fn) => runInTransaction(db, active, "BEGIN", fn),
    close: () => db.close(),
  };
}
