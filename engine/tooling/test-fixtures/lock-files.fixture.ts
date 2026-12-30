import { writeFileSync } from "node:fs";

import { holdLockDb } from "../../src/commands/shared/lock-db.ts";
import { guardDefer } from "../parity/write-guard.ts";

export { guardDefer };

/** Writes a fixture file; a lock database gets the content a first lock leaves in it. */
export function putFile(path: string, body: string | Uint8Array): void {
  if (path.endsWith(".lock.sqlite")) holdLockDb(path).release();
  else writeFileSync(path, body);
}

/** A lock database records the SQLite version that wrote it, so trees compare only its kind. */
export function comparable(path: string, body: string): string {
  return path.endsWith(".lock.sqlite") && body.startsWith("SQLite format 3")
    ? "lock database"
    : body;
}

/** Holds the lock at `path` as another process would, and returns its release. */
export const holdFile = (path: string): (() => void) => holdLockDb(path).release;
