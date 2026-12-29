import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";

export const STAGE_PREFIX = "orch.tmp.";

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const codeOf = (error: unknown): string =>
  String((error as NodeJS.ErrnoException | undefined)?.code ?? "");

export const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Removes a private scratch directory this process created. It is never state. */
export const removeScratch = (dir: string): void =>
  fs.rmSync(dir, { recursive: true, force: true });

export const stagePath = (dir: string): string => join(dir, STAGE_PREFIX + randomUUID());

export function syncDir(path: string): void {
  const fd = fs.openSync(path, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function writeStaged(path: string, bytes: string | Uint8Array, mode: number): void {
  const fd = fs.openSync(path, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Replaces `<dir>/<name>` through a synced staged file, then syncs the directory. */
export function replaceFile(
  dir: string,
  name: string,
  bytes: string | Uint8Array,
  mode = 0o600,
): void {
  const staged = stagePath(dir);
  try {
    writeStaged(staged, bytes, mode);
    fs.renameSync(staged, join(dir, name));
  } finally {
    fs.rmSync(staged, { force: true });
  }
  syncDir(dir);
}
