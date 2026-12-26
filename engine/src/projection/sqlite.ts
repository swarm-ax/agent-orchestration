import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const WAL_MIN_SQLITE_VERSION = 3051003;
const JOURNAL_RETRY_SLEEPER = new Int32Array(new SharedArrayBuffer(4));

export type JournalMode = "wal" | "delete";

export type OpenProjectionOptions = {
  journalMode?: JournalMode;
  sqliteVersion?: number;
  openBusyTimeout?: number;
};

export type ProjectionConnection = {
  db: DatabaseSync;
  journalMode: JournalMode;
  sqliteVersion: number;
};

export function sqliteCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("errcode" in error)) return undefined;
  const code = error.errcode;
  return typeof code === "number" && Number.isSafeInteger(code) ? code & 255 : undefined;
}

export function digest(key: string): Buffer {
  return createHash("blake2b512").update(key).digest().subarray(0, 12);
}

export function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new RangeError("Unsafe projection count");
  return value;
}

function sqliteVersionNumber(db: DatabaseSync): number {
  const version = String(db.prepare("SELECT sqlite_version() AS version").get()?.version);
  const parts = version.split(".");
  if (parts.length < 3) throw new RangeError("Unsafe projection count");
  return (
    count(Number(parts[0])) * 1000000 + count(Number(parts[1])) * 1000 + count(Number(parts[2]))
  );
}

function journalModeForVersion(version: number): JournalMode {
  return count(version) >= WAL_MIN_SQLITE_VERSION ? "wal" : "delete";
}

export function openWithJournalRetry<T>(
  path: string,
  busyTimeoutMs: number,
  configure: (db: DatabaseSync) => T,
): T {
  const end = performance.now() + busyTimeoutMs;
  for (;;) {
    const db = new DatabaseSync(path);
    try {
      return configure(db);
    } catch (error) {
      // A failed journal-mode switch can leave locks on the connection.
      db.close();
      const code = sqliteCode(error);
      const remaining = end - performance.now();
      if ((code !== 5 && code !== 6) || remaining <= 0) throw error;
      Atomics.wait(JOURNAL_RETRY_SLEEPER, 0, 0, Math.min(1 + Math.random() * 4, remaining));
      if (performance.now() >= end) throw error;
    }
  }
}

export function openProjectionWithMode(
  path: string,
  options?: OpenProjectionOptions,
): ProjectionConnection {
  const openTimeout =
    options?.openBusyTimeout === undefined ? 1000 : count(options.openBusyTimeout);
  return openWithJournalRetry(path, openTimeout, (db) => {
    db.exec("PRAGMA busy_timeout=0");
    const runtimeVersion = sqliteVersionNumber(db);
    const effectiveVersion =
      options?.sqliteVersion === undefined
        ? runtimeVersion
        : Math.min(count(options.sqliteVersion), runtimeVersion);
    const targetMode: JournalMode =
      options?.journalMode === "delete" ? "delete" : journalModeForVersion(effectiveVersion);
    db.exec("PRAGMA synchronous=OFF");
    db.exec(targetMode === "wal" ? "PRAGMA journal_mode=WAL" : "PRAGMA journal_mode=DELETE");
    if (
      db.prepare("PRAGMA journal_mode").get()?.journal_mode !== targetMode ||
      db.prepare("PRAGMA synchronous").get()?.synchronous !== 0 ||
      db.prepare("PRAGMA busy_timeout").get()?.timeout !== 0
    )
      throw new Error(
        targetMode === "wal"
          ? "Projection requires WAL, synchronous=OFF, and busy_timeout=0"
          : "Projection requires DELETE, synchronous=OFF, and busy_timeout=0",
      );
    return { db, journalMode: targetMode, sqliteVersion: effectiveVersion };
  });
}

export function openProjection(path: string, options?: OpenProjectionOptions): DatabaseSync {
  return openProjectionWithMode(path, options).db;
}
