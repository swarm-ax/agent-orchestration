import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { parseTable } from "./boundary.ts";

type FileStat = ReturnType<typeof stat>;
export type ReadBytes = (path: string) => Buffer;
export type IndexedEntry = { name: string; kind: "plan" | "other" | "invalid" };
type LockIdentity = { readonly path: string; readonly dev: bigint; readonly ino: bigint };

function stat(path: string) {
  return lstatSync(path, { bigint: true });
}

function fingerprint(info: FileStat): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.mode].join(":");
}

/**
 * Acquire the cooperative exclusive lockfile shared with orch_item.py.
 * Unlinks only when the lockfile still matches the inode created by this call.
 * Note: OS rename is not compare-and-swap against arbitrary uncooperative editors,
 * so cooperative writers (both TypeScript PlanCatalog and Python orch_item.py)
 * serialize on `<plan>.items.cas.lock` and fail closed on contention or divergence.
 */
function acquireReplaceLock(targetPath: string): LockIdentity {
  const lockPath = `${targetPath}.items.cas.lock`;
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new Error(`Plan file is locked by another writer (${lockPath}); retry sync`);
    throw error;
  }
  try {
    const info = lstatSync(lockPath, { bigint: true });
    return { path: lockPath, dev: info.dev, ino: info.ino };
  } finally {
    closeSync(fd);
  }
}

function releaseReplaceLock(lock: LockIdentity): void {
  const current = lstatSync(lock.path, { bigint: true, throwIfNoEntry: false });
  if (current !== undefined && current.dev === lock.dev && current.ino === lock.ino) {
    rmSync(lock.path, { force: true });
  }
}

export function readStable(
  path: string,
  readBytes: ReadBytes,
): { bytes: Buffer; stamp: string; mode: number } {
  const before = stat(path);
  if (!before.isFile()) throw new Error("Expected a regular Markdown file");
  const bytes = readBytes(path);
  const stamp = fingerprint(before);
  const after = stat(path);
  if (!after.isFile() || stamp !== fingerprint(after) || BigInt(bytes.length) !== before.size)
    throw new Error("Markdown changed while being read");
  return { bytes, stamp, mode: Number(before.mode & 0o7777n) };
}

export function replaceChecked(
  path: string,
  base: ReturnType<typeof readStable>,
  bytes: Buffer,
  readBytes: ReadBytes,
  options: { makeTempDir?: (prefix: string) => string } = {},
): void {
  const lock = acquireReplaceLock(path);
  let temporary: string | undefined;
  try {
    const makeTempDir = options.makeTempDir ?? mkdtempSync;
    temporary = makeTempDir(join(dirname(path), ".orch-plan-"));
    const staged = join(temporary, "projection");
    const fd = openSync(staged, "wx", 0o600);
    try {
      writeFileSync(fd, bytes);
      fchmodSync(fd, base.mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const current = readStable(path, readBytes);
    if (current.stamp !== base.stamp || !current.bytes.equals(base.bytes))
      throw new Error("Markdown changed before projection replace");
    renameSync(staged, path);
    if (process.platform !== "win32") {
      const dir = openSync(dirname(path), "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    }
  } finally {
    try {
      if (temporary !== undefined) rmSync(temporary, { recursive: true, force: true });
    } finally {
      releaseReplaceLock(lock);
    }
  }
}

function classify(bytes: Buffer): IndexedEntry["kind"] {
  try {
    return parseTable(bytes) ? "plan" : "other";
  } catch {
    return "invalid";
  }
}

function kindOf(value: unknown): IndexedEntry["kind"] {
  if (value === "plan" || value === "other" || value === "invalid") return value;
  throw new Error("Invalid PlanCatalog entry kind");
}

export function scanDirectory(
  db: DatabaseSync,
  root: string,
  readBytes: ReadBytes,
): IndexedEntry[] {
  const cached = new Map(
    db
      .prepare("SELECT name, stamp, kind FROM entries")
      .all()
      .map((row) => [String(row.name), row]),
  );
  const store = db.prepare(
    "INSERT INTO entries(name, stamp, kind) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET stamp = excluded.stamp, kind = excluded.kind",
  );
  const forget = db.prepare("DELETE FROM entries WHERE name = ?");
  const entries: IndexedEntry[] = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith(".md")) continue;
    const path = join(root, name);
    const info = stat(path);
    if (!info.isFile()) continue;
    const previous = cached.get(name);
    const stamp = fingerprint(info);
    if (previous?.stamp === stamp) {
      entries.push({ name, kind: kindOf(previous.kind) });
    } else {
      const file = readStable(path, readBytes);
      const kind = classify(file.bytes);
      store.run(name, file.stamp, kind);
      entries.push({ name, kind });
    }
    cached.delete(name);
  }
  for (const name of cached.keys()) forget.run(name);
  return entries;
}
