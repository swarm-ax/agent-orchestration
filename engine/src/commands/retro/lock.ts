import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { deferNow } from "../shared/result.ts";

export type Locker = readonly [file: string, args: readonly string[]];
type Env = Readonly<Record<string, string | undefined>>;

const LOCKERS: readonly Locker[] = [
  ["flock", ["-x", "0"]],
  ["python3", ["-I", "-S", "-c", "import fcntl; fcntl.flock(0, fcntl.LOCK_EX)"]],
];
const OPEN =
  constants.O_RDWR |
  constants.O_APPEND |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

/** The helper must run before the first write: a lock that cannot be taken later cannot defer. */
function works(locker: Locker, env: Env): boolean {
  const fd = openSync("/dev/null", constants.O_RDONLY);
  try {
    return spawnSync(locker[0], locker[1], { stdio: [fd, "ignore", "ignore"], env }).status === 0;
  } finally {
    closeSync(fd);
  }
}

/** The first lock helper in an absolute directory of the caller's PATH; relative entries are skipped. */
export function findLocker(env: Env): Locker {
  for (const [name, args] of LOCKERS)
    for (const dir of (env.PATH ?? "").split(":")) {
      const file = join(dir, name);
      if (isAbsolute(file) && works([file, args], env)) return [file, args];
    }
  return deferNow("no working flock or python3 on PATH");
}

function holds(fd: number, path: string, locker: Locker, env: Env): boolean {
  if (!fstatSync(fd).isFile()) throw new Error("lock path is not a file");
  const run = spawnSync(locker[0], locker[1], { stdio: [fd, "ignore", "ignore"], env });
  if (run.error !== undefined || run.status !== 0) throw new Error("lock helper failed");
  const [now, opened] = [lstatSync(path, { throwIfNoEntry: false }), fstatSync(fd)];
  return now?.ino === opened.ino && now.dev === opened.dev;
}

/** `_file_lock`: the descriptor of the lock file with the exclusive lock held on it. */
export function acquire(path: string, locker: Locker, env: Env): number {
  for (;;) {
    const fd = openSync(path, OPEN, 0o666);
    let held = false;
    try {
      held = holds(fd, path, locker, env);
    } finally {
      if (!held) closeSync(fd);
    }
    if (held) return fd;
  }
}
