// POSIX ShardFs adapter over node:fs and node:sqlite, implementing the contract in safe-fs.ts.
// - Every open adds O_NOFOLLOW | O_NONBLOCK; libuv always adds O_CLOEXEC (Node has no constant).
// - EACCES and other unexpected errors are thrown as-is, so the caller fails closed.
// - The lock is BEGIN IMMEDIATE on the lock DB, opened as `file:…?mode=rw`: SQLite never creates
//   the file (withPrivate() did), so a dangling symlink swapped in cannot make it create a target.
// - POSIX record locks belong to the process and drop when any of its fds on the file closes, so
//   this process never opens a lock DB or its sidecars while it holds that lock.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { deadline, retry } from "../index-store/locks.ts";
import { unsafe, UnsafeShardPath, type FileInfo, type ShardFs } from "./safe-fs.ts";

const SAFE = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const READ = fs.constants.O_RDONLY | SAFE;
const APPEND = fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | SAFE;
const DIRECTORY = READ | fs.constants.O_DIRECTORY;
const REFUSED = ["ELOOP", "EMLINK", "ENXIO", "EISDIR", "EOPNOTSUPP"];
const held = new Set<string>();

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

function guard(path: string): void {
  for (const lock of held)
    if (path === lock || path.startsWith(`${lock}-`))
      throw new Error(
        `Shard lock ${lock} is held in this process; action: do not nest its appends`,
      );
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
    guard(path);
    try {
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
  lock(path, expected, settings, critical) {
    guard(path);
    const { lockTimeoutMs: timeout, lockRetryMinMs: min, lockRetryMaxMs: max } = settings;
    let db: DatabaseSync;
    try {
      db = retry(deadline({ timeout, min, max }), () => acquire(path, expected));
    } catch (error) {
      if (error instanceof UnsafeShardPath) throw error;
      throw new Error(
        `Cannot lock shard at ${path}; action: retry, or raise preferences.storage.lock_timeout_ms`,
        { cause: error },
      );
    }
    held.add(path);
    try {
      return critical();
    } finally {
      held.delete(path);
      db.close();
    }
  },
  digest: (bytes) => createHash("sha256").update(bytes).digest("hex"),
};
