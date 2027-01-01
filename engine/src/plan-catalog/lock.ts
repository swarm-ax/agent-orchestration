import { fstatSync, lstatSync } from "node:fs";
import process from "node:process";

import { deferOnUnsafeLock, holdLockDb, tryLockDb } from "../commands/shared/lock-db.ts";
import { pythonRegex } from "../parity/regex.ts";

const DESCRIPTOR = pythonRegex(String.raw`^[1-9][0-9]*\Z`);

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Whether the current holder lent its lock to this process. A lending Python writer
 * (orch_plan_state.write) starts a rollback journal and passes its descriptor in AO_PLAN_LOCK_FD.
 * SQLite deletes that file on release, or when the next holder recovers from a killed one, so the
 * descriptor matches the path only while the writer that opened it holds the lock.
 */
function lentByHolder(lockPath: string, env: Env): boolean {
  const text = env.AO_PLAN_LOCK_FD ?? "";
  const fd = Number(text);
  if (!DESCRIPTOR.test(text) || !Number.isSafeInteger(fd) || fd <= 2) return false;
  try {
    const opened = fstatSync(fd);
    const current = lstatSync(lockPath + "-journal");
    return current.isFile() && opened.dev === current.dev && opened.ino === current.ino;
  } catch {
    return false;
  }
}

export const PLAN_LOCK = ".items.lock.sqlite";

export function checkLockPath(planPath: string): void {
  deferOnUnsafeLock(planPath + PLAN_LOCK);
}

/** Takes the plan's Items lock, shared with Python, and returns its release. */
export function holdPlanLock(planPath: string, env: Env = process.env): () => void {
  const lockPath = planPath + PLAN_LOCK;
  try {
    if (lentByHolder(lockPath, env)) {
      // A free lock means that the parent is gone: take it here. Then check again who is busy.
      const own = tryLockDb(lockPath);
      if (own !== undefined) return own.release;
      if (lentByHolder(lockPath, env)) return () => undefined;
    }
    return holdLockDb(lockPath).release;
  } catch (cause) {
    throw new Error(
      `Cannot lock ${lockPath}; action: retry when no other writer holds it, and keep it a regular file with mode 0600`,
      { cause },
    );
  }
}

export function withPlanLock<T>(planPath: string, operation: () => T, env?: Env): T {
  const release = holdPlanLock(planPath, env);
  try {
    return operation();
  } finally {
    release();
  }
}
