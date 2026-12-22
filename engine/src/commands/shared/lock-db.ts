import { lstatSync } from "node:fs";

import {
  acquireLockDb,
  busy,
  deadline,
  type LockDbHandle,
  type Settings,
} from "../../index-store/locks.ts";

/** Python's `_sqlite_lock` waits the same 30 s and backs off by the same 1 to 10 ms (jitter in µs). */
const WAIT: Settings = { timeout: 30_000, min: 1_000, max: 10_000 };

/** SQLite grants BEGIN IMMEDIATE to every holder of a read-only file, so the owner needs both modes. */
function requireOwnerAccess(path: string): void {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const found = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (found !== undefined && (found.mode & 0o600) !== 0o600)
      throw new Error("Lock database is not writable by its owner");
  }
}

/** The exclusive lock Python's `_sqlite_lock` (orch_ledger.py) takes on the same permanent file. */
export function holdLockDb(path: string, wait: Settings = WAIT): LockDbHandle {
  requireOwnerAccess(path);
  return acquireLockDb(path, { limit: deadline(wait), journalMode: "delete" });
}

/** One attempt at the same lock: `undefined` while another connection holds it. */
export function tryLockDb(path: string): LockDbHandle | undefined {
  requireOwnerAccess(path);
  try {
    return acquireLockDb(path, { journalMode: "delete" });
  } catch (error) {
    if (busy(error)) return undefined;
    throw error;
  }
}
