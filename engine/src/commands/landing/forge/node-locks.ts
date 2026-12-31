// The production `Locks` (#1624): Python's landing locks are `.lock.sqlite` files `_sqlite_lock`
// takes, and these take the same files through the engine's lock database. Python's `_open_lock_db`
// checks come first, so an unusable file gives the same `LandingLockUnusable` text.
import { closeSync, constants, lstatSync, openSync, readFileSync } from "node:fs";

import { markLock, probing } from "../../../slice-router/wrote.ts";
import { Defer } from "../../review/report-text.ts";
import { tryLockDb, unsafeLock } from "../../shared/lock-db.ts";
import { PyOSError } from "./errors.ts";
import type { Locks, SleepClock } from "./state-files.ts";

/** `orch_landing_base.LandingLockUnusable`: a lock file that cannot be opened or locked. */
export class LandingLockUnusable extends PyOSError {}

// `os.strerror` for the errors creating the file can raise; any other defers.
const STRERROR = new Map([
  ["ENOENT", "No such file or directory"],
  ["EACCES", "Permission denied"],
  ["ENOTDIR", "Not a directory"],
  ["EROFS", "Read-only file system"],
]);
const UNSAFE = "unsafe lock database";

const unusable = (path: string, reason: string) =>
  new LandingLockUnusable(
    `landing lock ${path} is unusable (${reason}); make it a regular 0600 file you own in a writable directory, then retry`,
  );

/** `_open_lock_db`'s checks: create the file 0600 unless it exists, then each file a regular 0600 one of ours. */
function check(path: string): void {
  try {
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code !== "EEXIST") {
      const reason = STRERROR.get(code);
      if (reason === undefined)
        throw new Defer("Python names this lock file error with os.strerror");
      throw unusable(path, reason);
    }
  }
  if (unsafeLock(path)) throw unusable(path, UNSAFE);
}

// A writer may already own the database. On Linux the kernel lock table lets us
// wait without taking even SQLite's shared read lock. This is only a contention
// hint: the real lock and the in-lock ledger verification remain authoritative.
function writerActive(path: string): boolean {
  try {
    closeSync(openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
    if (process.platform !== "linux") return false;
    const info = lstatSync(path, { bigint: true });
    const dev = info.dev;
    const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
    const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
    const hex = (value: bigint) => value.toString(16).padStart(2, "0");
    const key = " " + hex(major) + ":" + hex(minor) + ":" + String(info.ino) + " ";
    return readFileSync("/proc/locks", "utf8")
      .split("\n")
      .some((line) => line.includes(" WRITE ") && line.includes(key));
  } catch {
    // Missing database or unavailable procfs. check() handles file errors.
    return false;
  }
}

/** One attempt at a lock that is no lock database: its release, or `undefined` while it is held. */
type Hold = (path: string) => (() => void) | undefined;
let hold: Hold | undefined;
/** Sets how to take those locks (`flock.ts`), which the compiled engine cannot. Without it they defer. */
export const useFlock = (take: Hold | undefined): void => {
  hold = take;
};

function tryLock<T>(
  path: string,
  work: () => T,
  before?: () => void,
): { readonly value: T } | undefined {
  if (probing()) return { value: work() };
  markLock();
  if (!path.endsWith(".lock.sqlite")) {
    if (hold === undefined) throw new Defer("Python takes this landing lock with flock");
    const release = hold(path);
    if (release === undefined) return undefined;
    try {
      return { value: work() };
    } finally {
      release();
    }
  }
  if (before) {
    const busy = writerActive(path);
    before();
    if (busy) return undefined;
  }
  check(path);
  let handle;
  try {
    handle = tryLockDb(path);
  } catch {
    // `_sqlite_lock` turns every SQLite failure into this `OSError(EIO, ...)`.
    throw unusable(path, "lock database is unusable or busy");
  }
  if (handle === undefined) return undefined;
  try {
    return { value: work() };
  } finally {
    handle.release();
  }
}

/** What a command may spend waiting for held locks. `waiting` starts or continues a wait and returns
 * the milliseconds left, or throws when none are; `stop` ends the wait, before any work runs. */
export interface LockWait {
  waiting(path: string): number;
  stop(): void;
}

const [FIRST_WAIT_MS, LAST_WAIT_MS] = [5, 50];
/** ±25 %, so processes that found the lock held together do not retry together. */
const jittered = (ms: number): number => ms * (0.75 + Math.random() * 0.5);

/** The landing locks; `lock` retries after 5, 10, 20, 40, then every 50 ms (each ±25 %). Without
 * `wait` it has no limit, as `bounded_file_lock` without a deadline. */
export const nodeLocks = (
  clock: Pick<SleepClock, "sleep">,
  before?: () => void,
  wait?: LockWait,
): Locks => ({
  tryLock: (path, work) => tryLock(path, work, before),
  lock<T>(path: string, work: () => T): T {
    const locked = (): T => {
      wait?.stop();
      return work();
    };
    try {
      for (let step = FIRST_WAIT_MS; ; step = Math.min(step * 2, LAST_WAIT_MS)) {
        const held = tryLock(path, locked, before);
        if (held !== undefined) return held.value;
        const left = wait?.waiting(path) ?? Number.POSITIVE_INFINITY;
        clock.sleep(Math.min(jittered(step), left) / 1000);
      }
    } finally {
      wait?.stop();
    }
  },
});
