import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

import { codeOf, replaceFile } from "../installer/files.ts";
import { tryLock } from "./store.ts";

export const RETRY_ACTION = "action: keep watching with cli.ts wait (or your PR-watch tool)";
export const HEARTBEAT = 5 * 60_000;
export const serviceLock = (dir: string): string => join(dir, "service.lock");

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

export function healthWriter(dir: string): (healthy: boolean, now: number) => void {
  let saved: string | undefined;
  let time = 0;
  return (healthy: boolean, now: number): void => {
    const next = healthy ? "ok" : "failed";
    if (saved === next && now - time < HEARTBEAT) return;
    // The store tidies leftover staged files in this folder after an interrupted write.
    replaceFile(join(dir, "watches"), "health", next);
    saved = next;
    time = now;
  };
}

function checked(dir: string, now: number): string {
  try {
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const fd = openSync(join(dir, "watches", "health"), flags);
    try {
      const meta = fstatSync(fd);
      if (!meta.isFile() || now - meta.mtimeMs > 2 * HEARTBEAT + 120_000) return "no recent check";
      const bytes = Buffer.alloc(2);
      return meta.size === 2 && readSync(fd, bytes) === 2 && bytes.toString() === "ok"
        ? ""
        : "last check failed";
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return codeOf(error) === "ENOENT" ? "waiting for first check" : "cannot read check health";
  }
}

/** The marker only records install intent. Only the separate service lock can assert liveness. */
export function healthStatus(dir: string, now: number): string {
  try {
    const enabled = stat(join(dir, "enabled"));
    if (enabled !== undefined && !enabled.isFile()) return "unhealthy (invalid enabled marker)";
    const lock = serviceLock(dir);
    if (stat(lock)?.isFile() === true) {
      const release = tryLock(lock, 1000);
      if (release === undefined) {
        const problem = checked(dir, now);
        return problem === "" ? "running" : `unhealthy (${problem})`;
      }
      release();
    }
    return enabled === undefined ? "not running" : "unhealthy (enabled service is stopped)";
  } catch {
    return "unhealthy (cannot inspect service state)";
  }
}
