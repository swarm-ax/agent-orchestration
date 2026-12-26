import type { DatabaseSync } from "node:sqlite";

import { openWithJournalRetry } from "../projection/sqlite.ts";
import { assertBusyTimeoutMs, readInt } from "../state-store/entry.ts";

const schemaVersion = 1;
const schema = `
  CREATE TABLE meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    schema_version INTEGER NOT NULL,
    root TEXT NOT NULL
  ) STRICT;
  CREATE TABLE entries (
    name TEXT PRIMARY KEY,
    stamp TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('plan', 'other', 'invalid'))
  ) STRICT;
  CREATE TABLE plans (
    name TEXT PRIMARY KEY,
    snapshot TEXT NOT NULL
  ) STRICT;
`;

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function openCatalog(path: string, root: string, busyTimeoutMs: number): DatabaseSync {
  assertBusyTimeoutMs(busyTimeoutMs);
  const db = openWithJournalRetry(path, busyTimeoutMs, (connection) => {
    connection.exec("PRAGMA journal_mode=WAL");
    return connection;
  });
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    db.exec("PRAGMA synchronous=NORMAL");
    if (
      db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal" ||
      db.prepare("PRAGMA synchronous").get()?.synchronous !== 1
    )
      throw new Error("PlanCatalog requires WAL and synchronous=NORMAL");
    transaction(db, () => {
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) != 'sqlite_'",
        )
        .all();
      if (tables.length === 0) {
        db.exec(schema);
        db.prepare("INSERT INTO meta VALUES (1, ?, ?)").run(schemaVersion, root);
      }
      const meta = db.prepare("SELECT schema_version, root FROM meta WHERE singleton = 1").get();
      if (readInt(meta?.schema_version, "schema_version") !== schemaVersion)
        throw new Error(
          `Unsupported PlanCatalog schema version ${String(meta?.schema_version)}; expected ${schemaVersion}`,
        );
      if (meta?.root !== root) throw new Error("PlanCatalog database belongs to another directory");
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
