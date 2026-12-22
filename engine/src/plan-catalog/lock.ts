import { fstatSync, lstatSync } from "node:fs";
import process from "node:process";

import { holdLockDb, tryLockDb } from "../commands/shared/lock-db.ts";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Whether a Python writer that holds the lock started this process. It passes a descriptor of the
 * lock database in AO_PLAN_LOCK_FD (orch_plan_state.write) and keeps the lock until this process
 * ends. SQLite's locks belong to the parent, so the descriptor only proves which file it holds.
 */
function lentByParent(lockPath: string, env: Env): boolean {
  const fd = Number(env.AO_PLAN_LOCK_FD);
  if (!Number.isSafeInteger(fd) || fd <= 2) return false;
  try {
    const opened = fstatSync(fd);
    const current = lstatSync(lockPath);
    return current.isFile() && opened.dev === current.dev && opened.ino === current.ino;
  } catch {
    return false;
  }
}

/** Takes the plan's Items lock, shared with Python, and returns its release. */
export function holdPlanLock(planPath: string, env: Env = process.env): () => void {
  const lockPath = `${planPath}.items.lock.sqlite`;
  try {
    if (!lentByParent(lockPath, env)) return holdLockDb(lockPath).release;
    // Busy is the parent's own lock. A free lock means that the parent is gone: take it here.
    const own = tryLockDb(lockPath);
    return () => own?.release();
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
