import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

import { markWrite } from "../../slice-router/wrote.ts";
import { action, deferNow } from "../selection/types.ts";
import { holdLockDb, tryLockDb } from "../shared/lock-db.ts";
import { textOf } from "./files.ts";
import { finish } from "./result.ts";

const { O_APPEND, O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const { O_RDONLY, O_WRONLY } = fs.constants;

/** What one mutation changes: the new lease text, the audit rows, and whether the lease goes away. */
type Change = { rows: string[]; replace?: string; remove?: boolean };
export type Turn = { commit: (change: Change) => void };

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function closeQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // Nothing is left to undo: the lock and the descriptor end with this process anyway.
  }
}

/** `os.makedirs(dir, 0o700)`: only the last directory gets 0o700, the parents get the default mode. */
function makeDirs(dir: string, mode: number): void {
  try {
    fs.mkdirSync(dir, mode);
  } catch (error) {
    if (errno(error) === "ENOENT" && dirname(dir) !== dir) {
      makeDirs(dirname(dir), 0o777);
      return makeDirs(dir, mode);
    }
    if (errno(error) !== "EEXIST") throw error;
  }
}

/** One open decides everything: a link, FIFO, device or directory defers; only ENOENT means absent. */
function openPlain(path: string, flags: number, mode: number): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, flags | O_NOFOLLOW | O_NONBLOCK, mode);
  } catch (error) {
    return errno(error) === "ENOENT" ? undefined : deferNow("state file is a link or unreadable");
  }
  let plain = false;
  try {
    plain = fs.fstatSync(fd).isFile();
  } finally {
    if (!plain) fs.closeSync(fd);
  }
  return plain ? fd : deferNow("state file is not a plain file");
}

/** The lease text, or `undefined` when the file is absent; anything odd defers. */
export function readState(path: string, max: number): string | undefined {
  const fd = openPlain(path, O_RDONLY, 0);
  if (fd === undefined) return undefined;
  try {
    const buffer = Buffer.alloc(max + 1);
    let size = 0;
    for (let count = 1; count > 0 && size <= max; size += count)
      count = fs.readSync(fd, buffer, size, max + 1 - size, null);
    return textOf(buffer.subarray(0, size), max) ?? deferNow("lease file needs Python");
  } finally {
    fs.closeSync(fd);
  }
}

/** Waits like Python; `busy` answers for a lock that is still held, so Python does not wait again. */
function take(lock: string, busy: () => never): ReturnType<typeof holdLockDb> {
  try {
    return holdLockDb(lock);
  } catch {
    // The last attempt below tells a lock that is still held from one that cannot be used.
  }
  let last: ReturnType<typeof tryLockDb>;
  try {
    last = tryLockDb(lock);
  } catch {
    return deferNow("lock is a link, a special file or not private");
  }
  return last ?? busy();
}

/** Python's `_turn_locked`: the same permanent SQLite lock file, held for one read and replace. */
function locked<T>(lock: string, busy: () => never, work: () => T): T {
  const held = take(lock, busy);
  try {
    return work();
  } finally {
    held.release();
  }
}

function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  for (let done = 0; done < bytes.length;) {
    const count = fs.writeSync(fd, bytes, done, bytes.length - done);
    if (count <= 0) throw new Error("short write");
    done += count;
  }
}

/** Python's `_atomic_text(mode=0o600)` plus fsync: a staged file replaces the lease, never a partial one. */
function replaceFile(dirFd: number, path: string, text: string): void {
  let temp = "";
  let fd: number | undefined;
  for (let tries = 0; fd === undefined; tries++) {
    temp = join(dirname(path), `.orch-${randomBytes(6).toString("hex")}`);
    try {
      fd = fs.openSync(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    } catch (error) {
      if (errno(error) !== "EEXIST" || tries >= 100) throw error;
    }
  }
  try {
    try {
      writeAll(fd, text);
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    markWrite(path);
    fs.renameSync(temp, path);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Only this process creates the temp file; it may already be gone.
    }
    throw error;
  }
  fs.fsyncSync(dirFd);
}

/**
 * Everything that may defer happens first and changes no lease: the directory, the lock and, in
 * `commit`, the audit log. From the first write on nothing defers: Python would repeat a write that
 * already happened, so a failure is final.
 */
export function withTurn<T>(
  state: string,
  resource: string,
  busy: () => never,
  work: (turn: Turn) => T,
): T {
  const dir = dirname(state);
  makeDirs(dir, 0o700);
  let dirFd: number;
  try {
    dirFd = fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch {
    return deferNow("state directory is a link or not a directory");
  }
  const commit = (change: Change): void => {
    const audit = `${state.slice(0, -".json".length)}.audit.jsonl`;
    const fd = openPlain(audit, O_WRONLY | O_APPEND | O_CREAT, 0o600) ?? deferNow("audit vanished");
    try {
      if (change.replace !== undefined) replaceFile(dirFd, state, change.replace);
      if (change.rows.length > 0) markWrite(audit);
      for (const row of change.rows) writeAll(fd, row + "\n");
      fs.fsyncSync(fd);
      if (change.remove === true) {
        markWrite(state);
        fs.unlinkSync(state);
        fs.fsyncSync(dirFd);
      }
    } catch (error) {
      const status = `orch.py operator-turn status --resource ${resource}`;
      finish(1, [
        `error: the turn files may have changed, but writing them failed (${errno(error) ?? "unknown"})`,
        action(
          `${status}; if it stays held: orch.py operator-turn break --resource ${resource} --reason TEXT`,
        ),
      ]);
    } finally {
      closeQuietly(fd);
    }
  };
  try {
    return locked(`${state}.lock.sqlite`, busy, () => work({ commit }));
  } finally {
    closeQuietly(dirFd);
  }
}
