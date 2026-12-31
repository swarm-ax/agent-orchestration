import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { codeOf, replaceFile } from "../installer/files.ts";
import { sqliteCode } from "../projection/sqlite.ts";

export const RETRY_ACTION = "action: keep watching with cli.ts wait (or your PR-watch tool)";
export const HEARTBEAT = 5 * 60_000;
export const serviceLock = (dir: string): string => join(dir, "service.lock");

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

export function healthWriter(
  dir: string,
): (healthy: boolean, now: number, delivery?: boolean) => void {
  let saved: string | undefined;
  let time = 0;
  return (healthy: boolean, now: number, delivery = false): void => {
    const next = healthy ? (delivery ? "t3" : "ok") : "failed";
    if (saved === next && now - time < HEARTBEAT) return;
    // The store tidies leftover staged files in this folder after an interrupted write.
    replaceFile(join(dir, "watches"), "health", next);
    saved = next;
    time = now;
  };
}

/** A new lease must earn delivery health on its own first pass. */
export function invalidateDeliveryHealth(dir: string, now: number): void {
  if (checked(dir, now) === "t3") replaceFile(join(dir, "watches"), "health", "ok");
}

function checked(dir: string, now: number): string {
  try {
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const fd = openSync(join(dir, "watches", "health"), flags);
    try {
      const meta = fstatSync(fd);
      if (!meta.isFile() || now - meta.mtimeMs > 2 * HEARTBEAT + 120_000) return "no recent check";
      const bytes = Buffer.alloc(2);
      if (meta.size === 2 && readSync(fd, bytes) === 2) {
        const value = bytes.toString();
        if (value === "ok" || value === "t3") return value;
      }
      return "last check failed";
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return codeOf(error) === "ENOENT" ? "waiting for first check" : "cannot read check health";
  }
}

/** A read-only probe cannot make concurrent status readers look like a service. */
function leaseHeld(lock: string): boolean {
  const db = new DatabaseSync(lock, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=0");
    db.prepare("PRAGMA user_version").get();
    return false;
  } catch (error) {
    if (sqliteCode(error) === 5) return true;
    throw error;
  } finally {
    db.close();
  }
}

export function hasServiceLease(dir: string): boolean {
  const lock = serviceLock(dir);
  return stat(lock)?.isFile() === true && leaseHeld(lock);
}

/** The marker records install intent. The exclusive service lease establishes liveness. */
export function inspectService(
  dir: string,
  now: number,
): { active: boolean; status: string; delivery?: boolean } {
  const enabled = stat(join(dir, "enabled"));
  if (enabled !== undefined && !enabled.isFile())
    return { active: false, status: "unhealthy (invalid enabled marker)" };
  if (hasServiceLease(dir)) {
    const problem = checked(dir, now);
    if (problem === "ok" || problem === "t3")
      return { active: true, status: "running", delivery: problem === "t3" };
    return { active: true, status: `unhealthy (${problem})` };
  }
  return enabled === undefined
    ? { active: false, status: "not running" }
    : { active: true, status: "unhealthy (enabled service is stopped)" };
}

export function healthStatus(dir: string, now: number): string {
  try {
    return inspectService(dir, now).status;
  } catch {
    return "unhealthy (cannot inspect service state)";
  }
}
