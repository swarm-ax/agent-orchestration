import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

import { action, deferNow } from "../selection/types.ts";
import { textOf } from "./files.ts";
import { finish } from "./result.ts";

const { O_APPEND, O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const { O_RDONLY, O_RDWR, O_WRONLY } = fs.constants;
// Python writers take flock(2) on the same lock file (orch_ledger._file_lock). The lock belongs to
// the open file description, so it outlives the helper and ends when this process closes the fd.
const FLOCK = "import fcntl; fcntl.flock(0, fcntl.LOCK_EX)";

export type Env = Readonly<Record<string, string | undefined>>;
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

function python(env: Env, code: string, stdin: number | "ignore"): boolean {
  const search = env.PATH === undefined ? {} : { PATH: env.PATH };
  const run = spawnSync("python3", ["-I", "-S", "-c", code], {
    env: search,
    stdio: [stdin, "ignore", "ignore"],
  });
  return run.status === 0;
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

function sameFile(left: number, right: number): boolean {
  const [one, two] = [fs.fstatSync(left), fs.fstatSync(right)];
  return one.dev === two.dev && one.ino === two.ino;
}

/** Python's `_file_lock`: take flock, and start over when the lock file was retired while waiting. */
function locked<T>(lock: string, env: Env, work: () => T): T {
  for (;;) {
    const fd = openPlain(lock, O_RDWR | O_APPEND | O_CREAT, 0o666) ?? deferNow("lock vanished");
    try {
      if (!python(env, FLOCK, fd)) deferNow("flock failed");
      const now = openPlain(lock, O_RDONLY, 0);
      const same = now !== undefined && sameFile(fd, now);
      if (now !== undefined) fs.closeSync(now);
      if (same) return work();
    } finally {
      closeQuietly(fd);
    }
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
 * Everything that may defer happens first and writes nothing: python3 on PATH (so no lock file is
 * left behind without it), the directory, the lock and, in `commit`, the audit log. From the first
 * write on nothing defers: Python would repeat a write that already happened, so a failure is final.
 */
export function withTurn<T>(state: string, env: Env, resource: string, work: (turn: Turn) => T): T {
  if (!python(env, "import fcntl", "ignore")) deferNow("python3 with flock is not available");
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
      for (const row of change.rows) writeAll(fd, row + "\n");
      fs.fsyncSync(fd);
      if (change.remove === true) {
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
    return locked(`${state}.lock`, env, () => work({ commit }));
  } finally {
    closeQuietly(dirFd);
  }
}
