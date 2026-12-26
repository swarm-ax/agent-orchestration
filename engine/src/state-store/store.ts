import { constants, DatabaseSync } from "node:sqlite";

import { openWithJournalRetry } from "../projection/sqlite.ts";
import { guardedPath, registerHandle } from "./handle-guard.ts";
import {
  STATE_STORE_SCHEMA_DDL,
  STATE_STORE_SCHEMA_VERSION,
  STATE_STORE_V2_DDL,
  STATE_STORE_V3_DDL,
  STATE_STORE_V4_DDL,
} from "./schema.ts";

const MIN_SQLITE_VERSION = 3051003;
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;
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

  constructor(found: number, expected: number, detail?: string) {
    super(detail ?? `Unsupported state-store schema version ${found}; expected ${expected}`);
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
  if (typeof value !== "string") throw new TypeError(`Expected string for ${name}`);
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

export function assertSqliteVersion(db: DatabaseSync): void {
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

export function readSchemaVersion(db: DatabaseSync): number {
  const meta = db
    .prepare("SELECT type FROM sqlite_master WHERE name = 'meta' COLLATE NOCASE")
    .get();
  if (meta === undefined) throw missingMetadata(db);
  const invalidMeta = () =>
    new SchemaVersionError(
      Number.NaN,
      STATE_STORE_SCHEMA_VERSION,
      "Invalid state-store metadata table",
    );
  if (meta.type !== "table") throw invalidMeta();

  let rows;
  try {
    const query = db.prepare("SELECT singleton, schema_version FROM meta LIMIT 2");
    query.setReadBigInts(true);
    rows = query.all();
  } catch (error) {
    if (sqliteCode(error) !== 1) throw error;
    throw invalidMeta();
  }
  const row = rows[0];
  if (row === undefined) throw missingMetadata(db);
  if (rows.length !== 1 || row.singleton !== 1n) throw invalidMeta();
  const version = row.schema_version;
  if (typeof version === "bigint" && version >= MIN_SAFE_BIGINT && version <= MAX_SAFE_BIGINT)
    return Number(version);
  throw new SchemaVersionError(
    typeof version === "number" ? version : Number.NaN,
    STATE_STORE_SCHEMA_VERSION,
  );
}

function missingMetadata(db: DatabaseSync): SchemaVersionError {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'meta' AND substr(name, 1, 7) != 'sqlite_' ORDER BY name",
    )
    .all()
    .map((row) => readText(row.name, "name"));
  return new SchemaVersionError(
    Number.NaN,
    STATE_STORE_SCHEMA_VERSION,
    `State-store metadata row is missing (tables: ${tables.join(", ")})`,
  );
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
    const existingTable = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE (type = 'table' OR name = 'meta' COLLATE NOCASE) AND substr(name, 1, 7) != 'sqlite_' LIMIT 1",
      )
      .get();
    if (existingTable === undefined) {
      db.exec(STATE_STORE_SCHEMA_DDL);
      db.prepare(
        "INSERT INTO meta(singleton, schema_version, created_at_ms, updated_at_ms) VALUES (1, ?, ?, ?)",
      ).run(STATE_STORE_SCHEMA_VERSION, nowMs, nowMs);
    } else {
      const version = readSchemaVersion(db);
      if (version === 1 || version === 2 || version === 3) {
        if (version === 1) db.exec(STATE_STORE_V2_DDL);
        if (version <= 2) db.exec(STATE_STORE_V3_DDL);
        db.exec(STATE_STORE_V4_DDL);
        db.prepare("UPDATE meta SET schema_version = ?, updated_at_ms = ? WHERE singleton = 1").run(
          STATE_STORE_SCHEMA_VERSION,
          nowMs,
        );
      } else if (version !== STATE_STORE_SCHEMA_VERSION) {
        throw new SchemaVersionError(version, STATE_STORE_SCHEMA_VERSION);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

export function runInTransaction<T>(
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

export function openStateStore(raw: string, options: StateStoreOptions = {}): StateStore {
  const path = guardedPath(raw, "shared");
  const busyTimeoutMs = assertBusyTimeoutMs(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
  const nowMs = assertNonNegativeInt(options.nowMs ?? 0, "nowMs");
  const db = openWithJournalRetry(path, busyTimeoutMs, (connection) => {
    assertSqliteVersion(connection);
    connection.exec("PRAGMA journal_mode=WAL");
    return connection;
  });
  const close = registerHandle(db);
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    db.exec("PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON");
    const journalMode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    const synchronous = db.prepare("PRAGMA synchronous").get()?.synchronous;
    const foreignKeys = db.prepare("PRAGMA foreign_keys").get()?.foreign_keys;
    if (journalMode !== "wal" || synchronous !== 1 || foreignKeys !== 1)
      throw new Error(
        `State store requires WAL, synchronous=NORMAL, and foreign_keys=ON (got journal_mode=${String(journalMode)}, synchronous=${String(synchronous)}, foreign_keys=${String(foreignKeys)})`,
      );
    initializeSchema(db, nowMs);
  } catch (error) {
    close();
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
    close,
  };
}

/** What a snapshot statement may do: read main, and write only to its own TEMP tables. */
const IMAGE_READS = new Set([
  constants.SQLITE_SELECT,
  constants.SQLITE_READ,
  constants.SQLITE_FUNCTION,
  constants.SQLITE_RECURSIVE,
  constants.SQLITE_TRANSACTION,
]);
const IMAGE_TEMP_WRITES = new Set([
  constants.SQLITE_CREATE_TEMP_TABLE,
  constants.SQLITE_DROP_TEMP_TABLE,
  constants.SQLITE_INSERT,
  constants.SQLITE_UPDATE,
  constants.SQLITE_DELETE,
]);

// node:sqlite has no SQLITE_DESERIALIZE_READONLY, so an authorizer keeps main as it was read and
// denies the rest: PRAGMA, ATTACH (which VACUUM and VACUUM INTO also need), schema and triggers.
function imageAuthorizer(action: number, _a: unknown, _b: unknown, database: unknown): number {
  const allowed = IMAGE_READS.has(action) || (database === "temp" && IMAGE_TEMP_WRITES.has(action));
  return allowed ? constants.SQLITE_OK : constants.SQLITE_DENY;
}

/**
 * A reader over a database image in memory: SQLite opens no file, lock or side file for it,
 * no statement can change main, and TEMP tables (inferAdmitted's shadow table) stay in memory.
 */
export function openStateImage(image: Uint8Array): StateReader {
  const db = new DatabaseSync(":memory:");
  try {
    db.deserialize(image);
    db.exec("PRAGMA temp_store = MEMORY");
    db.setAuthorizer(imageAuthorizer);
    assertSqliteVersion(db);
    const version = readSchemaVersion(db);
    if (version !== STATE_STORE_SCHEMA_VERSION)
      throw new SchemaVersionError(version, STATE_STORE_SCHEMA_VERSION);
  } catch (error) {
    db.close();
    throw error;
  }
  const active = { value: false };
  return {
    db,
    path: ":memory:",
    read: (fn) => runInTransaction(db, active, "BEGIN", fn),
    close: () => db.close(),
  };
}

export function openStateReader(
  raw: string,
  options: Pick<StateStoreOptions, "busyTimeoutMs"> = {},
): StateReader {
  const path = guardedPath(raw, "shared");
  const busyTimeoutMs = assertBusyTimeoutMs(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
  const db = new DatabaseSync(path, { readOnly: true });
  const close = registerHandle(db);
  try {
    assertSqliteVersion(db);
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    const journalMode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (journalMode !== "wal")
      throw new Error(`State reader requires WAL mode (got journal_mode=${String(journalMode)})`);
    const version = readSchemaVersion(db);
    if (version !== STATE_STORE_SCHEMA_VERSION)
      throw new SchemaVersionError(version, STATE_STORE_SCHEMA_VERSION);
  } catch (error) {
    close();
    throw error;
  }

  const active = { value: false };
  return {
    db,
    path,
    read<T>(fn: (connection: DatabaseSync) => T): T {
      return runInTransaction(db, active, "BEGIN", fn);
    },
    close,
  };
}
