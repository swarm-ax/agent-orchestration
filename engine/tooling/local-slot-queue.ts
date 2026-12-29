import { lstatSync, mkdirSync, mkdtempSync, opendirSync, rmdirSync } from "node:fs";
import { basename, join } from "node:path";

// tools/local_slot_queue.py shares the names and limits on disk.
const MAX_WAITERS = 64;
const MARKER = /^\d{13}-(\d{1,10})-\w{6,8}$/u;
export const OLDER_WAITER_GRACE_MS = 350;

function remove(path: string): void {
  try {
    rmdirSync(path);
  } catch {
    // Another waiter can still be using the directory.
  }
}

function isLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ESRCH" || error.code === "EPERM")
    )
      return false;
    throw error;
  }
}

function snapshot(directory: string): { oldest: string; count: number } | undefined {
  let scanned = 0;
  let oldest = "";
  let count = 0;
  try {
    const dir = opendirSync(directory, { bufferSize: 16 });
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        const pid = Number(MARKER.exec(entry.name)?.[1]);
        if (
          ++scanned > MAX_WAITERS ||
          !entry.isDirectory() ||
          !Number.isInteger(pid) ||
          pid > 0x7fff_ffff ||
          pid <= 0
        )
          return undefined;
        if (!isLive(pid)) {
          remove(join(directory, entry.name));
          continue;
        }
        count++;
        if (oldest === "" || entry.name < oldest) oldest = entry.name;
      }
    } finally {
      dir.closeSync();
    }
  } catch {
    return undefined;
  }
  return { oldest, count };
}

type SlotQueue = {
  yieldToOlder(): boolean;
  missedSlot(): void;
  waiting(): number | undefined;
  leave(): void;
};

export function enterSlotQueue(pool: string, kind: string): SlotQueue | undefined {
  const directory = join(pool, `.queue-${kind}`);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) return undefined;
    const path = mkdtempSync(
      join(directory, `${String(Date.now()).padStart(13, "0")}-${process.pid}-`),
    );
    const own = basename(path);
    let yieldedTo: string | undefined;
    return {
      yieldToOlder(): boolean {
        const oldest = snapshot(directory)?.oldest;
        if (oldest === undefined || oldest === "" || oldest >= own || oldest === yieldedTo)
          return false;
        yieldedTo = oldest;
        return true;
      },
      missedSlot(): void {
        yieldedTo = undefined;
      },
      waiting(): number | undefined {
        return snapshot(directory)?.count;
      },
      leave(): void {
        remove(path);
        remove(directory);
      },
    };
  } catch {
    return undefined;
  }
}
