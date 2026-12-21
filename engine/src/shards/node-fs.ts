import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { deadline, retry } from "../index-store/locks.ts";
import { openProjection } from "../projection/sqlite.ts";
import type { ShardFs } from "./log.ts";

function withFd<T>(path: string, flags: string | number, use: (fd: number) => T): T {
  const fd = fs.openSync(path, flags, 0o600);
  try {
    return use(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const uid = process.getuid?.();
// Refuses a symlink atomically (ELOOP) instead of creating or opening its target.
const PRIVATE_APPEND =
  fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;
class UnsafeLock extends Error {}
const missing = (path: string) => fs.statSync(path, { throwIfNoEntry: false }) === undefined;
const syncDir = (path: string) => withFd(path, "r", fs.fsyncSync);

/**
 * Node implementation of the shard file layer. A lock is `BEGIN IMMEDIATE` on a private WAL lock DB;
 * SQLite creates its -wal/-shm sidecars with the main file's mode, so only the main file is checked.
 */
export const nodeShardFs: ShardFs = {
  stat(path) {
    const stat = fs.statSync(path, { throwIfNoEntry: false });
    return stat === undefined ? undefined : { inode: stat.ino, size: stat.size };
  },
  read(path, start, length) {
    const buffer = new Uint8Array(length);
    let done = 0;
    if (length > 0)
      withFd(path, "r", (fd) => {
        for (let count = -1; count !== 0 && done < length; done += count)
          count = fs.readSync(fd, buffer, done, length - done, start + done);
      });
    return buffer.subarray(0, done);
  },
  append(path, bytes, durable) {
    const fresh = missing(path);
    withFd(path, "a", (fd) => {
      for (let done = 0; done < bytes.length;) done += fs.writeSync(fd, bytes, done);
      if (durable) fs.fsyncSync(fd);
    });
    if (durable && fresh) syncDir(dirname(path));
  },
  ensureDir(path, durable) {
    const created = fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!durable || created === undefined) return;
    for (let current = path; ; current = dirname(current)) {
      syncDir(dirname(current));
      if (current === created || current === dirname(current)) return;
    }
  },
  directories(path) {
    if (missing(path)) return [];
    const entries = fs.readdirSync(path, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  },
  lock(path, settings, critical) {
    const unsafe = new UnsafeLock(
      `Unsafe shard lock ${path}; action: delete it so it is recreated as 0600`,
    );
    let lock: fs.Stats;
    try {
      lock = withFd(path, PRIVATE_APPEND, (fd) => fs.fstatSync(fd));
    } catch (error) {
      throw (error as NodeJS.ErrnoException).code === "ELOOP" ? unsafe : error;
    }
    if (!lock.isFile() || lock.nlink !== 1 || (lock.mode & 0o077) !== 0 || lock.uid !== uid)
      throw unsafe;
    const { lockTimeoutMs: timeout, lockRetryMinMs: min, lockRetryMaxMs: max } = settings;
    let db: DatabaseSync;
    try {
      db = retry(deadline({ timeout, min, max }), () => {
        const handle = openProjection(path);
        try {
          const now = fs.lstatSync(path, { throwIfNoEntry: false });
          if (
            now === undefined ||
            now.isSymbolicLink() ||
            now.ino !== lock.ino ||
            now.dev !== lock.dev
          )
            throw unsafe;
          handle.exec("BEGIN IMMEDIATE");
          return handle;
        } catch (error) {
          handle.close();
          throw error;
        }
      });
    } catch (error) {
      if (error instanceof UnsafeLock) throw error;
      throw new Error(
        `Cannot lock shard at ${path}; action: retry, or raise preferences.storage.lock_timeout_ms`,
        { cause: error },
      );
    }
    try {
      return critical();
    } finally {
      db.close();
    }
  },
  digest(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  },
};
