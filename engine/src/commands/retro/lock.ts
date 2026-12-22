import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { deferNow } from "../shared/result.ts";

/** The helper, its arguments and the only variable it runs with: the absolute entries of PATH. */
export type Locker = readonly [file: string, args: readonly string[], path: string];
type Env = Readonly<Record<string, string | undefined>>;

const LOCKERS: readonly (readonly [name: string, args: readonly string[]])[] = [
  ["flock", ["-x", "0"]],
  ["python3", ["-I", "-S", "-c", "import fcntl; fcntl.flock(0, fcntl.LOCK_EX)"]],
];
const OPEN =
  constants.O_RDWR |
  constants.O_APPEND |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

function run(locker: Locker, fd: number): boolean {
  const [file, args, PATH] = locker;
  const done = spawnSync(file, args, { stdio: [fd, "ignore", "ignore"], env: { PATH } });
  return done.error === undefined && done.status === 0;
}

/** The helper must run before the first write: a lock that cannot be taken later cannot defer. */
function works(locker: Locker): boolean {
  const fd = openSync("/dev/null", constants.O_RDONLY);
  try {
    return run(locker, fd);
  } finally {
    closeSync(fd);
  }
}

/** The first lock helper in an absolute directory of the caller's PATH; relative entries are skipped. */
export function findLocker(env: Env): Locker {
  const dirs = (env.PATH ?? "").split(":").filter((dir) => isAbsolute(dir));
  for (const [name, args] of LOCKERS)
    for (const dir of dirs) {
      const locker: Locker = [join(dir, name), args, dirs.join(":")];
      if (works(locker)) return locker;
    }
  return deferNow("no working flock or python3 on PATH");
}

function holds(fd: number, path: string, locker: Locker): boolean {
  if (!fstatSync(fd).isFile()) throw new Error("lock path is not a file");
  if (!run(locker, fd)) throw new Error("lock helper failed");
  const [now, opened] = [lstatSync(path, { throwIfNoEntry: false }), fstatSync(fd)];
  return now?.ino === opened.ino && now.dev === opened.dev;
}

/** `_file_lock`: the descriptor of the lock file with the exclusive lock held on it. */
export function acquire(path: string, locker: Locker): number {
  for (;;) {
    const fd = openSync(path, OPEN, 0o666);
    let held = false;
    try {
      held = holds(fd, path, locker);
    } finally {
      if (!held) closeSync(fd);
    }
    if (held) return fd;
  }
}
