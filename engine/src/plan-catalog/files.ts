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

import { markWrite, rehearsing } from "../slice-router/wrote.ts";
import { parseTable } from "./boundary.ts";

type FileStat = ReturnType<typeof stat>;
export type ReadBytes = (path: string) => Buffer;
export type IndexedEntry = { name: string; kind: "plan" | "other" | "invalid" };

function stat(path: string) {
  return lstatSync(path, { bigint: true });
}

function fingerprint(info: FileStat): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.mode}`;
}

const STABLE_READ_ATTEMPTS = 4;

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

export function readStableRetry(
  path: string,
  readBytes: ReadBytes,
  attempts = STABLE_READ_ATTEMPTS,
): ReturnType<typeof readStable> {
  for (let attempt = 1; ; attempt++) {
    try {
      return readStable(path, readBytes);
    } catch (error) {
      if (
        attempt >= attempts ||
        !(error instanceof Error) ||
        error.message !== "Markdown changed while being read"
      )
        throw error;
    }
  }
}

export function replaceChecked(
  path: string,
  base: ReturnType<typeof readStable>,
  bytes: Buffer,
  readBytes: ReadBytes,
  beforeWrite?: () => void,
): void {
  // Ahead of admission this is the first write: not even the temporary folder may be left behind.
  if (rehearsing()) markWrite(path);
  const temporary = mkdtempSync(join(dirname(path), ".orch-plan-"));
  const staged = join(temporary, "projection");
  try {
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
    beforeWrite?.();
    markWrite(path);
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
    rmSync(temporary, { recursive: true, force: true });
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
      const file = readStableRetry(path, readBytes);
      const kind = classify(file.bytes);
      store.run(name, file.stamp, kind);
      entries.push({ name, kind });
    }
    cached.delete(name);
  }
  for (const name of cached.keys()) forget.run(name);
  return entries;
}
