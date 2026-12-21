import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, statSync } from "node:fs";
import process from "node:process";

// Python writers take flock(2) on the same path in orch_ledger._file_lock. A flock belongs to
// the open file description, so after the helper locks the shared descriptor and exits, this
// process holds the lock until it closes the descriptor, and the kernel releases it on exit.
const helper = "import fcntl; fcntl.flock(0, fcntl.LOCK_EX)";

function lockDescriptor(fd: number, lockPath: string): void {
  const result = spawnSync("python3", ["-I", "-S", "-c", helper], {
    stdio: [fd, "ignore", "ignore"],
  });
  if (result.status !== 0)
    throw new Error(`Cannot lock ${lockPath}; action: put python3 on PATH and retry`);
}

function sameFile(fd: number, path: string): boolean {
  const opened = fstatSync(fd);
  const current = statSync(path, { throwIfNoEntry: false });
  return current !== undefined && opened.dev === current.dev && opened.ino === current.ino;
}

// A Python writer that already holds the lock passes its descriptor in AO_PLAN_LOCK_FD.
function inherited(lockPath: string): number | undefined {
  const fd = Number(process.env.AO_PLAN_LOCK_FD);
  try {
    return Number.isSafeInteger(fd) && fd > 2 && sameFile(fd, lockPath) ? fd : undefined;
  } catch {
    return undefined;
  }
}

export function withPlanLock<T>(planPath: string, operation: () => T): T {
  const lockPath = `${planPath}.items.lock`;
  const shared = inherited(lockPath);
  if (shared !== undefined) {
    lockDescriptor(shared, lockPath);
    return operation();
  }
  for (;;) {
    const fd = openSync(lockPath, "a", 0o600);
    try {
      lockDescriptor(fd, lockPath);
      // Match Python: retry when the lock file was replaced while this process waited.
      if (sameFile(fd, lockPath)) return operation();
    } finally {
      closeSync(fd);
    }
  }
}
