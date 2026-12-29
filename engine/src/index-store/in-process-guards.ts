import { lstatSync, type Stats as FsStats } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { pythonRegex } from "../parity/regex.ts";
import { readRegularFile } from "../regular-file.ts";
import type { Boot } from "./boot.ts";
import { revision, type Manifest } from "./cursor.ts";

export type { Boot };

const BOOT_UUID = pythonRegex(
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\Z",
);

export function resolveBootId(override: Boot | null | undefined): Boot | null {
  if (override !== undefined) return override;
  if (process.platform !== "linux") return null;
  let value = "";
  try {
    value = readRegularFile("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    value = "";
  }
  return BOOT_UUID.test(value) ? { kind: "linux", value } : null;
}

function isHexGenerationId(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const code = value.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

/** Checks `meta` freshness read-only without running `PRAGMA journal_mode` or modifying the DB. */
export function isFreshGenerationReadOnly(
  cacheDir: string,
  ledger: string,
  files: Manifest,
): boolean {
  try {
    const parsed = JSON.parse(readRegularFile(join(cacheDir, "current"), "utf8")) as {
      generation?: unknown;
    };
    if (!isHexGenerationId(parsed.generation)) return false;
    const dbPath = join(cacheDir, `${parsed.generation}.sqlite`);
    const stat = lstatSync(dbPath, { throwIfNoEntry: false });
    if (!stat || !isPrivateFile(stat)) return false;
    const dbUrl = `${pathToFileURL(dbPath).href}?immutable=1`;
    const db = new DatabaseSync(dbUrl, { readOnly: true });
    try {
      const meta = db
        .prepare("SELECT ledger, generation, revision FROM meta WHERE singleton=1")
        .get();
      return (
        meta !== undefined &&
        meta.ledger === ledger &&
        meta.generation === parsed.generation &&
        meta.revision === revision(files)
      );
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export function isPrivateFile(stat: FsStats): boolean {
  const uid = process.getuid?.();
  return (
    uid !== undefined &&
    stat.isFile() &&
    stat.nlink === 1 &&
    (stat.mode & 0o077) === 0 &&
    stat.uid === uid
  );
}

export function checkCacheDir(
  cacheDir: string,
): { reason: "missing" | "unsafe_cache"; message: string } | null {
  const uid = process.getuid?.();
  if (uid === undefined) return { reason: "unsafe_cache", message: "User identity unavailable" };
  const dirStat = lstatSync(cacheDir, { throwIfNoEntry: false });
  if (!dirStat) return { reason: "missing", message: "Projection cache directory missing" };
  if (!dirStat.isDirectory() || dirStat.uid !== uid || (dirStat.mode & 0o077) !== 0)
    return { reason: "unsafe_cache", message: "Unsafe projection cache directory" };
  const parentStat = lstatSync(dirname(cacheDir), { throwIfNoEntry: false });
  if (
    !parentStat ||
    !parentStat.isDirectory() ||
    parentStat.uid !== uid ||
    (parentStat.mode & 0o022) !== 0
  )
    return { reason: "unsafe_cache", message: "Unsafe projection cache parent directory" };
  return null;
}

export function checkLockFile(lockPath: string): string | null {
  for (const suffix of ["", "-journal", "-shm", "-wal"]) {
    const stat = lstatSync(lockPath + suffix, { throwIfNoEntry: false });
    if (!stat) continue;
    if (suffix !== "" && stat.isFile() && stat.nlink === 0) continue;
    if (!isPrivateFile(stat)) return "Unsafe projection lock file";
  }
  return null;
}

export function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}
