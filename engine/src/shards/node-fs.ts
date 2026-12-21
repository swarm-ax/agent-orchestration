import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname } from "node:path";

import { deadline, locked } from "../index-store/locks.ts";
import type { ShardFs } from "./log.ts";

function withFd<T>(path: string, flags: string, use: (fd: number) => T): T {
  const fd = fs.openSync(path, flags, 0o600);
  try {
    return use(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const missing = (path: string) => fs.statSync(path, { throwIfNoEntry: false }) === undefined;
const syncDir = (path: string) => withFd(path, "r", fs.fsyncSync);

/** Node implementation of the shard file layer; locks reuse the index store's permanent 1-row lock DB. */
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
    const { lockTimeoutMs: timeout, lockRetryMinMs: min, lockRetryMaxMs: max } = settings;
    const state = { entered: false };
    withFd(path, "a", () => undefined);
    try {
      return locked(path, deadline({ timeout, min, max }), () => {
        state.entered = true;
        return critical();
      });
    } catch (error) {
      if (state.entered) throw error;
      throw new Error(
        `Cannot lock shard at ${path}; action: retry, or raise preferences.storage.lock_timeout_ms`,
        { cause: error },
      );
    }
  },
  digest(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  },
};
