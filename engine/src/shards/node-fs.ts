// POSIX ShardFs adapter over node:fs and node:sqlite, implementing the contract in safe-fs.ts.
// - Every open adds O_NOFOLLOW | O_NONBLOCK; libuv always adds O_CLOEXEC (Node has no constant).
// - EACCES and other unexpected errors are thrown as-is, so the caller fails closed.
// - The lock is BEGIN IMMEDIATE on the lock DB, opened as `file:…?mode=rw`: SQLite never creates
//   the file (withPrivate() did), so a dangling symlink swapped in cannot make it create a target.
// - POSIX record locks belong to the process and drop when any of its fds on the file closes, so
//   this process never opens a lock DB or its sidecars while it holds that lock. A held lock is
//   matched by its canonical path and by its dev/inode, so aliases (trailing slash, relative root,
//   symlinked ancestor, `symlink/..`, hard link) are refused before any open.
// - The canonical path is realpath(3) of the directory plus the name. Node's path helpers (and
//   pathToFileURL) collapse `..` before the kernel resolves the symlink in front of it, so lock()
//   opens, checks and records the lock DB only through that one canonical path.
// - Settings are in ms; index-store/locks.ts takes retry pauses in µs, so they are scaled here.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { deadline, retry } from "../index-store/locks.ts";
import { unsafe, UnsafeShardPath, type FileInfo, type ShardFs } from "./safe-fs.ts";

const SAFE = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const READ = fs.constants.O_RDONLY | SAFE;
const APPEND = fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | SAFE;
const DIRECTORY = READ | fs.constants.O_DIRECTORY;
const REFUSED = ["ELOOP", "EMLINK", "ENXIO", "EISDIR", "EOPNOTSUPP"];
const SIDECARS = ["", "-journal", "-wal", "-shm"];
const held: { canonical: string; dev: number; inode: number }[] = [];

function code(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function info(stat: fs.Stats): FileInfo {
  const kind = stat.isFile()
    ? "file"
    : stat.isDirectory()
      ? "directory"
      : stat.isSymbolicLink()
        ? "symlink"
        : "other";
  return {
    kind,
    uid: stat.uid,
    mode: stat.mode,
    nlink: stat.nlink,
    dev: stat.dev,
    inode: stat.ino,
    size: stat.size,
  };
}

/** Refuse a held lock or its sidecars, by canonical path or by dev/inode; return the path. */
function guard(path: string, known?: FileInfo): string {
  const name = join(fs.realpathSync.native(dirname(path)), basename(path));
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  const ids = [known, stat === undefined ? undefined : info(stat)];
  for (const lock of held)
    if (
      SIDECARS.some((suffix) => name === lock.canonical + suffix) ||
      ids.some((id) => id?.dev === lock.dev && id.inode === lock.inode)
    )
      throw new Error(
        `Shard lock ${lock.canonical} is held in this process; action: do not nest its appends`,
      );
  return name;
}

function acquire(path: string, expected: FileInfo): DatabaseSync {
  const db = new DatabaseSync(`${pathToFileURL(path).href}?mode=rw`);
  try {
    const now = fs.lstatSync(path, { throwIfNoEntry: false });
    if (now?.isFile() !== true || now.dev !== expected.dev || now.ino !== expected.inode)
      throw unsafe(path, "replaced before the lock opened", `rm ${path}`);
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The process-wide POSIX adapter for the shard file layer. */
export const nodeShardFs: ShardFs = {
  uid: process.getuid?.() ?? -1,
  lstat(path) {
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    return stat === undefined ? undefined : info(stat);
  },
  mkdir(path) {
    try {
      fs.mkdirSync(path, { mode: 0o700 });
      return true;
    } catch (error) {
      if (code(error) === "EEXIST") return false;
      throw error;
    }
  },
  open(path, intent) {
    try {
      guard(path);
      return { handle: fs.openSync(path, intent === "read" ? READ : APPEND, 0o600) };
    } catch (error) {
      if (code(error) === "ENOENT" && intent === "read") return "missing";
      if (REFUSED.includes(String(code(error)))) return "refused";
      throw error;
    }
  },
  fstat: (handle) => info(fs.fstatSync(handle)),
  read(handle, start, length) {
    const buffer = new Uint8Array(length);
    let done = 0;
    for (let count = -1; count !== 0 && done < length; done += count)
      count = fs.readSync(handle, buffer, done, length - done, start + done);
    return buffer.subarray(0, done);
  },
  write(handle, bytes) {
    for (let done = 0; done < bytes.length;) done += fs.writeSync(handle, bytes, done);
  },
  sync: (handle) => fs.fsyncSync(handle),
  syncDir(path) {
    const handle = fs.openSync(path, DIRECTORY);
    try {
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
  },
  close: (handle) => fs.closeSync(handle),
  directories(path) {
    try {
      const entries = fs.readdirSync(path, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch (error) {
      if (code(error) === "ENOENT") return [];
      throw error;
    }
  },
  files(path) {
    try {
      const entries = fs.readdirSync(path, { withFileTypes: true });
      return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    } catch (error) {
      if (code(error) === "ENOENT") return [];
      throw error;
    }
  },
  lock(path, expected, settings, critical) {
    const name = guard(path, expected);
    const { lockTimeoutMs: timeout, lockRetryMinMs: min, lockRetryMaxMs: max } = settings;
    let db: DatabaseSync;
    try {
      const limit = deadline({ timeout, min: min * 1000, max: max * 1000 });
      db = retry(limit, () => acquire(name, expected));
    } catch (error) {
      if (error instanceof UnsafeShardPath) throw error;
      throw new Error(
        `Cannot lock shard at ${path}; action: retry, or raise preferences.storage.lock_timeout_ms`,
        { cause: error },
      );
    }
    const entry = { canonical: name, dev: expected.dev, inode: expected.inode };
    held.push(entry);
    try {
      return critical();
    } finally {
      held.splice(held.indexOf(entry), 1);
      db.close();
    }
  },
  digest: (bytes) => createHash("sha256").update(bytes).digest("hex"),
};
