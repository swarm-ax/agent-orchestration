import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  statSync,
} from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import process from "node:process";

// Python writers take flock(2) on the same path in orch_ledger._file_lock. A flock belongs to
// the open file description, so after the helper locks the shared descriptor and exits, this
// process holds the lock until it closes the descriptor, and the kernel releases it on exit.
const helper = "import fcntl; fcntl.flock(0, fcntl.LOCK_EX)";
const lockOpenFlags =
  constants.O_RDWR |
  constants.O_APPEND |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

type ResolvedPython = { exe: string; path: string };

function findPython(env: NodeJS.ProcessEnv): ResolvedPython | undefined {
  const dirs = (env.PATH ?? "").split(delimiter).filter((dir) => isAbsolute(dir));
  for (const dir of dirs) {
    const exe = join(dir, "python3");
    try {
      if (!statSync(exe).isFile()) continue;
      accessSync(exe, constants.X_OK);
      return { exe, path: dirs.join(delimiter) };
    } catch {
      continue;
    }
  }
  return undefined;
}

function lockDescriptor(python: ResolvedPython, fd: number, lockPath: string): void {
  const result = spawnSync(python.exe, ["-I", "-S", "-c", helper], {
    stdio: [fd, "ignore", "ignore"],
    env: { PATH: python.path },
  });
  if (result.error !== undefined || result.status !== 0)
    throw new Error(`Cannot lock ${lockPath}; action: put python3 on PATH and retry`);
}

function sameFile(fd: number, path: string): boolean {
  const opened = fstatSync(fd);
  const current = lstatSync(path, { throwIfNoEntry: false });
  return (
    opened.isFile() &&
    current !== undefined &&
    current.isFile() &&
    opened.dev === current.dev &&
    opened.ino === current.ino
  );
}

// A Python writer that already holds the lock passes its descriptor in AO_PLAN_LOCK_FD.
function inherited(lockPath: string, env: NodeJS.ProcessEnv): number | undefined {
  const fd = Number(env.AO_PLAN_LOCK_FD);
  try {
    return Number.isSafeInteger(fd) && fd > 2 && sameFile(fd, lockPath) ? fd : undefined;
  } catch {
    return undefined;
  }
}

export function withPlanLock<T>(
  planPath: string,
  operation: () => T,
  env: NodeJS.ProcessEnv = process.env,
): T {
  const lockPath = `${planPath}.items.lock`;
  const python = findPython(env);
  if (python === undefined)
    throw new Error(`Cannot lock ${lockPath}; action: put python3 on PATH and retry`);
  const shared = inherited(lockPath, env);
  if (shared !== undefined) {
    lockDescriptor(python, shared, lockPath);
    return operation();
  }
  for (;;) {
    const fd = openSync(lockPath, lockOpenFlags, 0o666);
    try {
      if (!fstatSync(fd).isFile())
        throw new Error(`Cannot lock ${lockPath}; action: replace it with a regular file`);
      lockDescriptor(python, fd, lockPath);
      // Match Python: retry when the lock file was replaced while this process waited.
      if (sameFile(fd, lockPath)) return operation();
    } finally {
      closeSync(fd);
    }
  }
}
