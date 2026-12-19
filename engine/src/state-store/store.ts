import { DatabaseSync } from "node:sqlite";

import {
  STATE_STORE_META_DDL,
  STATE_STORE_SCHEMA_DDL,
  STATE_STORE_SCHEMA_VERSION,
} from "./schema.ts";

const MIN_SQLITE_VERSION = 3051003;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export type StateStoreOptions = {
  readonly busyTimeoutMs?: number;
  readonly nowMs?: number;
};

export type StateReader = {
  readonly db: DatabaseSync;
  readonly path: string;
  read<T>(fn: (db: DatabaseSync) => T): T;
  close(): void;
};

export type StateStore = StateReader & {
  tx<T>(fn: (db: DatabaseSync) => T): T;
};

export class SchemaVersionError extends Error {
  readonly found: number;
  readonly expected: number;

  constructor(found: number, expected: number) {
    super(`Unsupported state-store schema version ${found}; expected ${expected}`);
    this.name = "SchemaVersionError";
    this.found = found;
    this.expected = expected;
  }
}

export function sqliteCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("errcode" in error)) return undefined;
  const code = error.errcode;
  return typeof code === "number" && Number.isSafeInteger(code) ? code & 255 : undefined;
}

export function assertNonNegativeInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} must be a non-negative safe integer`);
  return value;
}

export function assertPositiveInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

export function assertNonEmptyText(value: string, name: string): string {
  if (value.trim().length === 0) throw new RangeError(`${name} must be a non-empty string`);
  return value;
}

export function readCount(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`Unsafe ${name} count`);
  return value;
}

export function readInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new RangeError(`Unsafe ${name} integer`);
  return value;
}

export function readText(value: unknown, name: string): string {
  if (typeof value !== "string") throw new TypeError(`Expected string for ${name}`);
  return value;
}

function assertSqliteVersion(db: DatabaseSync): void {
  const raw = String(db.prepare("SELECT sqlite_version() AS version").get()?.version ?? "");
  const parts = raw.split(".").map(Number);
  const major = parts[0] ?? Number.NaN;
  const minor = parts[1] ?? Number.NaN;
  const patch = parts[2] ?? Number.NaN;
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch) ||
    major * 1000000 + minor * 1000 + patch < MIN_SQLITE_VERSION
  )
    throw new Error(`SQLite 3.51.3 or newer required (found ${raw || "unknown"})`);
}

function assertSchemaVersion(db: DatabaseSync): void {
  const row = db.prepare("SELECT schema_version FROM meta WHERE singleton = 1").get();
  if (row === undefined) throw new Error("State-store metadata row is missing");
  const version = readInt(row.schema_version, "schema_version");
  if (version !== STATE_STORE_SCHEMA_VERSION)
    throw new SchemaVersionError(version, STATE_STORE_SCHEMA_VERSION);
}

function initializeSchema(db: DatabaseSync, nowMs: number): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(STATE_STORE_META_DDL);
    const existing = db.prepare("SELECT schema_version FROM meta WHERE singleton = 1").get();
    if (existing === undefined) {
      db.exec(STATE_STORE_SCHEMA_DDL);
      db.prepare(
        "INSERT INTO meta(singleton, schema_version, created_at_ms, updated_at_ms) VALUES (1, ?, ?, ?)",
      ).run(STATE_STORE_SCHEMA_VERSION, nowMs, nowMs);
    } else {
      const version = readInt(existing.schema_version, "schema_version");
      if (version !== STATE_STORE_SCHEMA_VERSION)
        throw new SchemaVersionError(version, STATE_STORE_SCHEMA_VERSION);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function runRead<T>(
  db: DatabaseSync,
  active: { value: boolean },
  fn: (connection: DatabaseSync) => T,
): T {
  if (active.value) throw new Error("Nested state-store transactions are not allowed");
  active.value = true;
  db.exec("BEGIN");
  try {
    const result = fn(db);
    if (db.isTransaction) db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    active.value = false;
  }
}

export function openStateStore(path: string, options: StateStoreOptions = {}): StateStore {
  const busyTimeoutMs = assertPositiveInt(
    options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
    "busyTimeoutMs",
  );
  const nowMs = assertNonNegativeInt(options.nowMs ?? 0, "nowMs");
  const db = new DatabaseSync(path);
  try {
    assertSqliteVersion(db);
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON");
    const journalMode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    const synchronous = db.prepare("PRAGMA synchronous").get()?.synchronous;
    const foreignKeys = db.prepare("PRAGMA foreign_keys").get()?.foreign_keys;
    if (journalMode !== "wal" || synchronous !== 1 || foreignKeys !== 1)
      throw new Error(
        `State store requires WAL, synchronous=NORMAL, and foreign_keys=ON (got journal_mode=${String(journalMode)}, synchronous=${String(synchronous)}, foreign_keys=${String(foreignKeys)})`,
      );
    initializeSchema(db, nowMs);
  } catch (error) {
    db.close();
    throw error;
  }

  const active = { value: false };
  return {
    db,
    path,
    tx<T>(fn: (connection: DatabaseSync) => T): T {
      if (active.value) throw new Error("Nested state-store transactions are not allowed");
      active.value = true;
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      } finally {
        active.value = false;
      }
    },
    read<T>(fn: (connection: DatabaseSync) => T): T {
      return runRead(db, active, fn);
    },
    close(): void {
      db.close();
    },
  };
}

export function openStateReader(
  path: string,
  options: Pick<StateStoreOptions, "busyTimeoutMs"> = {},
): StateReader {
  const busyTimeoutMs = assertPositiveInt(
    options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
    "busyTimeoutMs",
  );
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assertSqliteVersion(db);
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    const journalMode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (journalMode !== "wal")
      throw new Error(`State reader requires WAL mode (got journal_mode=${String(journalMode)})`);
    assertSchemaVersion(db);
  } catch (error) {
    db.close();
    throw error;
  }

  const active = { value: false };
  return {
    db,
    path,
    read<T>(fn: (connection: DatabaseSync) => T): T {
      return runRead(db, active, fn);
    },
    close(): void {
      db.close();
    },
  };
}
