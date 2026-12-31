import { closeSync, constants, lstatSync, openSync, type Stats } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import {
  openProjection,
  openProjectionWithMode,
  sqliteCode,
  type JournalMode,
} from "../projection/sqlite.ts";

export type Settings = { timeout: number; min: number; max: number };
export type Deadline = Settings & { end: number };
export function deadline(settings: Settings): Deadline {
  if (
    ![settings.timeout, settings.min, settings.max].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    settings.min > settings.max
  )
    throw new Error("Invalid index settings");
  return { ...settings, end: performance.now() + settings.timeout };
}
export function busy(error: unknown): boolean {
  const code = sqliteCode(error);
  return code === 5 || code === 6;
}
class IndexTimeout extends Error {}
const sleeper = new Int32Array(new SharedArrayBuffer(4));
export function retry<T>(limit: Deadline, operation: () => T): T {
  for (;;) {
    if (performance.now() >= limit.end) throw new IndexTimeout("Index timeout");
    try {
      return operation();
    } catch (error) {
      const remaining = limit.end - performance.now();
      if (!busy(error) || remaining <= 0) throw error;
      const jitter = limit.min + Math.random() * (limit.max - limit.min);
      Atomics.wait(sleeper, 0, 0, Math.min(jitter / 1000, remaining));
    }
  }
}
function privateStat(s: Stats, allowVanished = false): void {
  if (allowVanished && s.isFile() && s.nlink === 0) return;
  if (!s.isFile() || s.nlink !== 1 || (s.mode & 0o077) !== 0 || s.uid !== process.getuid?.())
    throw new Error("Unsafe cache entry");
}
function privateFile(path: string): void {
  privateStat(lstatSync(path));
}
function checkSidecars(path: string): boolean {
  let exists = false;
  for (const suffix of ["", "-journal", "-shm", "-wal"]) {
    const s = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (s === undefined) continue;
    if (suffix === "") exists = true;
    privateStat(s, suffix !== "");
  }
  return exists;
}
export function ensurePrivateFile(path: string, onCreate?: () => void): void {
  if (checkSidecars(path)) return;
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_RDWR,
      0o600,
    );
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
      privateFile(path);
      return;
    }
    throw error;
  }
  try {
    onCreate?.();
  } finally {
    closeSync(fd);
  }
  privateFile(path);
}
export function open(path: string): DatabaseSync {
  checkSidecars(path);
  return openProjection(path);
}
export function transaction(
  db: DatabaseSync,
  limit: Deadline,
  write: () => void,
  beforeCommit?: () => void,
): void {
  retry(limit, () => db.exec("BEGIN IMMEDIATE"));
  try {
    write();
    retry(limit, () => {
      beforeCommit?.();
      db.exec("COMMIT");
    });
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        throw error;
      }
    }
    throw error;
  }
}
export type LockDbOptions = {
  limit?: Deadline;
  journalMode?: JournalMode;
  election?: boolean;
  publish?: { onEffect: () => void; beforeOpen: () => () => void } | undefined;
};
export type LockDbHandle = {
  db: DatabaseSync;
  journalMode: JournalMode;
  sqliteVersion: number;
  release: () => void;
};
/** Whether `db` is still empty, so that it may get the lock table; an unknown schema throws. */
function lacksLockGuard(db: DatabaseSync): boolean {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) return true;
  if (version !== 1) throw new Error("Invalid permanent lock schema");
  return false;
}
function initLockGuard(db: DatabaseSync, onEffect?: () => void): boolean {
  if (!lacksLockGuard(db)) return false;
  onEffect?.();
  db.exec(
    "CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT OR IGNORE INTO guard VALUES(1); PRAGMA user_version=1",
  );
  return true;
}

function validateLockGuard(db: DatabaseSync): void {
  const rows = db.prepare("SELECT id FROM guard").all();
  if (rows.length !== 1 || rows[0]?.id !== 1) throw new Error("Invalid permanent lock");
}
/** Whether `acquireLockDb` accepts the database at `path`, read without a lock or a write. */
export function readableLockDb(path: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(pathToFileURL(path).href + "?immutable=1", { readOnly: true });
    if (!lacksLockGuard(db)) validateLockGuard(db);
    return true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}
export function acquireLockDb(path: string, options?: LockDbOptions): LockDbHandle {
  const publish = options?.publish;
  ensurePrivateFile(path, publish?.onEffect);
  const limit = options?.limit;
  const singleAttempt = options?.election === true || limit === undefined;
  const openBusyTimeout = options?.election === true ? 1000 : 0;
  const journalMode = options?.journalMode ?? "delete";
  const sqlitePath = publish === undefined ? path : `${pathToFileURL(path).href}?mode=rw`;
  let verifyName: (() => void) | undefined;
  const openConn = () => {
    verifyName = publish?.beforeOpen();
    return openProjectionWithMode(sqlitePath, { journalMode, openBusyTimeout });
  };
  const conn = singleAttempt ? openConn() : retry(limit, openConn);
  const db = conn.db;
  let initialized = false;
  const statement = (sql: string): void => {
    if (singleAttempt) db.exec(sql);
    else retry(limit, () => db.exec(sql));
  };
  try {
    if (publish !== undefined) db.exec("PRAGMA synchronous=FULL");
    statement("BEGIN IMMEDIATE");
    verifyName?.();
    initialized = initLockGuard(db, publish?.onEffect);
    if (initialized && publish !== undefined) {
      statement("COMMIT");
      initialized = false;
      statement("BEGIN IMMEDIATE");
      verifyName?.();
    }
    validateLockGuard(db);
  } catch (error) {
    db.close();
    throw error;
  }
  let closed = false;
  return {
    db,
    journalMode: conn.journalMode,
    sqliteVersion: conn.sqliteVersion,
    release: () => {
      if (closed) return;
      closed = true;
      try {
        if (db.isTransaction) {
          if (initialized) {
            try {
              db.exec("PRAGMA busy_timeout=100; COMMIT");
            } catch {
              db.exec("ROLLBACK");
            }
          } else db.exec("ROLLBACK");
        }
      } catch {
        // Close releases the kernel lock even if commit or rollback fails.
      } finally {
        db.close();
      }
    },
  };
}
export function locked<T>(path: string, limit: Deadline, operation: () => T, election = false): T {
  let handle: LockDbHandle;
  try {
    handle = election
      ? acquireLockDb(path, { limit, election: true })
      : retry(limit, () => acquireLockDb(path, { limit }));
  } catch (error) {
    if (busy(error) || error instanceof IndexTimeout) throw error;
    throw new Error(
      "Cannot acquire " + path.slice(path.lastIndexOf("/") + 1) + ". Check permanent lock database",
    );
  }
  try {
    return operation();
  } finally {
    handle.release();
  }
}
export function streams<T>(ledger: string, limit: Deadline, operation: () => T): T {
  return locked(ledger + ".lock.sqlite", limit, () =>
    locked(ledger + ".usage.lock.sqlite", limit, operation),
  );
}
