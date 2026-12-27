// The production `Locks` (#1624): Python's landing locks are `.lock.sqlite` files `_sqlite_lock`
// takes, and these take the same files through the engine's lock database. Python's `_open_lock_db`
// checks come first, so an unusable file gives the same `LandingLockUnusable` text.
import { closeSync, constants, lstatSync, openSync } from "node:fs";

import { Defer } from "../../review/report-text.ts";
import { tryLockDb } from "../../shared/lock-db.ts";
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
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (info === undefined) continue;
    const owned = info.uid === process.getuid?.() && info.nlink === 1;
    if (!info.isFile() || (info.mode & 0o677) !== 0o600 || !owned) throw unusable(path, UNSAFE);
  }
}

/** Defer before any lock file exists: `check` creates the main file before it looks at sidecars. */
export function deferOnUnsafeSidecars(path: string): void {
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (info === undefined) continue;
    const owned = info.uid === process.getuid?.() && info.nlink === 1;
    if (!info.isFile() || (info.mode & 0o677) !== 0o600 || !owned)
      throw new Defer("Python names an unsafe lock sidecar");
  }
}

function tryLock<T>(path: string, work: () => T): { readonly value: T } | undefined {
  if (!path.endsWith(".lock.sqlite")) throw new Defer("Python takes this landing lock with flock");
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

/** The landing locks; `lock` tries every 50 ms without limit, as `bounded_file_lock` without a deadline. */
export const nodeLocks = (clock: Pick<SleepClock, "sleep">): Locks => ({
  tryLock,
  lock<T>(path: string, work: () => T): T {
    for (;;) {
      const held = tryLock(path, work);
      if (held !== undefined) return held.value;
      clock.sleep(0.05);
    }
  },
});
