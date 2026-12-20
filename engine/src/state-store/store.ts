import { DatabaseSync } from "node:sqlite";

import {
  STATE_STORE_META_DDL,
  STATE_STORE_SCHEMA_DDL,
  STATE_STORE_SCHEMA_VERSION,
} from "./schema.ts";

const MIN_SQLITE_VERSION = 3051003;
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const MAX_BUSY_TIMEOUT_MS = 0x7fffffff;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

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

export function assertBusyTimeoutMs(value: number): number {
  assertPositiveInt(value, "busyTimeoutMs");
  if (value > MAX_BUSY_TIMEOUT_MS)
    throw new RangeError(`busyTimeoutMs must be at most ${MAX_BUSY_TIMEOUT_MS}`);
  return value;
}

export function assertSafeAdd(left: number, right: number, name: string): number {
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right))
    throw new RangeError(`${name} operands must be safe integers`);
  const sum = BigInt(left) + BigInt(right);
  if (sum > MAX_SAFE_BIGINT || sum < MIN_SAFE_BIGINT)
    throw new RangeError(`${name} overflows safe integer`);
  return Number(sum);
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

function rollbackQuietly(db: DatabaseSync): void {
  if (!db.isTransaction) return;
  try {
    db.exec("ROLLBACK");
  } catch {
    return;
  }
}

function assertNotThenable(value: unknown): void {
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof value.then === "function"
  )
    throw new TypeError("State store callbacks must be synchronous");
}

function initializeSchema(db: DatabaseSync, nowMs: number): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(STATE_STORE_META_DDL);
    const existing = db.prepare("SELECT schema_version FROM meta WHERE singleton = 1").get();
    if (existing === undefined) {
      const existingTable = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'meta' AND substr(name, 1, 7) != 'sqlite_' LIMIT 1",
        )
        .get();
      if (existingTable !== undefined)
        throw new Error(
          `State-store metadata row is missing while existing table "${String(existingTable.name)}" is present`,
        );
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
    rollbackQuietly(db);
    throw error;
  }
}

function runInTransaction<T>(
  db: DatabaseSync,
  active: { value: boolean },
  beginSql: "BEGIN" | "BEGIN IMMEDIATE",
  fn: (connection: DatabaseSync) => T,
): T {
  if (active.value) throw new Error("Nested state-store transactions are not allowed");
  db.exec(beginSql);
  active.value = true;
  try {
    const result = fn(db);
    assertNotThenable(result);
    if (db.isTransaction) db.exec("COMMIT");
    return result;
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  } finally {
    active.value = false;
  }
}

export function openStateStore(path: string, options: StateStoreOptions = {}): StateStore {
  const busyTimeoutMs = assertBusyTimeoutMs(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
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
      return runInTransaction(db, active, "BEGIN IMMEDIATE", fn);
    },
    read<T>(fn: (connection: DatabaseSync) => T): T {
      return runInTransaction(db, active, "BEGIN", fn);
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
  const busyTimeoutMs = assertBusyTimeoutMs(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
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
      return runInTransaction(db, active, "BEGIN", fn);
    },
    close(): void {
      db.close();
    },
  };
}
