// A writer for a store that already exists (#1634 r1 F2, r2 F4-F5): opened read-write without
// creating the file, and checked on the connection that writes, at open and again inside each write
// transaction once it holds the write lock: still the file at `path` (dev and inode), in WAL mode,
// at the running schema. A file swapped, replaced or bumped meanwhile is refused and rolled back,
// so it is never created, migrated, switched to another journal or written.
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { closeTracked, isStoreOpenInProcess, trackOpenStore } from "./open-registry.ts";
import { STATE_STORE_SCHEMA_VERSION } from "./schema.ts";
import {
  assertBusyTimeoutMs,
  assertSqliteVersion,
  DEFAULT_BUSY_TIMEOUT_MS,
  readSchemaVersion,
  runInTransaction,
  SchemaVersionError,
} from "./store.ts";
import type { StateStore } from "./store.ts";

/** The file at `path` now, as SQLite opens it (links followed). */
const identity = (path: string): string => {
  const { dev, ino } = statSync(path, { bigint: true });
  return `${String(dev)}:${String(ino)}`;
};

/** Throws unless `db` is still the file at `path`, in WAL mode at the running schema. */
function assertStore(db: DatabaseSync, path: string, opened: string): void {
  if (identity(path) !== opened) throw new Error("State writer's file was replaced");
  const journal = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
  if (journal !== "wal") throw new Error(`State writer needs WAL (got ${String(journal)})`);
  const version = readSchemaVersion(db);
  if (version !== STATE_STORE_SCHEMA_VERSION)
    throw new SchemaVersionError(version, STATE_STORE_SCHEMA_VERSION);
}

/** Throws unless `path` exists and is in WAL mode at the running schema; nothing is written first. */
export function openExistingStore(
  path: string,
  options: { readonly busyTimeoutMs?: number } = {},
): StateStore {
  const busyTimeoutMs = assertBusyTimeoutMs(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
  if (isStoreOpenInProcess(path))
    throw Object.assign(new Error("State store is already open in this process"), { errcode: 5 });
  const opened = identity(path);
  const url = pathToFileURL(path);
  url.searchParams.set("mode", "rw");
  const db = new DatabaseSync(url);
  const release = trackOpenStore(path);
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    assertSqliteVersion(db);
    assertStore(db, path, opened);
    db.exec("PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON");
  } catch (error) {
    closeTracked(db, release);
    throw error;
  }
  const active = { value: false };
  return {
    db,
    path,
    // Checked again under the write lock: a commit or a replace since the open is seen here.
    tx: (fn) =>
      runInTransaction(db, active, "BEGIN IMMEDIATE", (connection) => {
        assertStore(connection, path, opened);
        return fn(connection);
      }),
    read: (fn) => runInTransaction(db, active, "BEGIN", fn),
    close: () => closeTracked(db, release),
  };
}
