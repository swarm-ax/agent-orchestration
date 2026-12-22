import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const WAL_MIN_SQLITE_VERSION = 3051003;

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

export function openProjectionWithMode(
  path: string,
  options?: OpenProjectionOptions,
): ProjectionConnection {
  const db = new DatabaseSync(path);
  try {
    const openTimeout =
      options?.openBusyTimeout === undefined ? 1000 : count(options.openBusyTimeout);
    db.exec("PRAGMA busy_timeout=" + openTimeout);
    const runtimeVersion = sqliteVersionNumber(db);
    const effectiveVersion =
      options?.sqliteVersion === undefined
        ? runtimeVersion
        : Math.min(count(options.sqliteVersion), runtimeVersion);
    const targetMode: JournalMode =
      options?.journalMode === "delete" ? "delete" : journalModeForVersion(effectiveVersion);
    const pragmas =
      targetMode === "wal"
        ? "PRAGMA synchronous=OFF; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0"
        : "PRAGMA synchronous=OFF; PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=0";
    db.exec(pragmas);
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
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openProjection(path: string, options?: OpenProjectionOptions): DatabaseSync {
  return openProjectionWithMode(path, options).db;
}
