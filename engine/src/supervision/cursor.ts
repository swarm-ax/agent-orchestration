// The supervisor's observer cursor (#615, W2-23 item 17): `<plans dir>/.supervision.cursor.json`
// numbers each exception transition, so a digest reader can tell new exceptions from known ones.
// - A key is `[plan, item, thread]` (an unparsed plan is `[plan, null, null]`), and its value is
//   its classification, the transition number and the instant it started. A number is assigned
//   only when a key appears or its classification changes, in key order (code points), so
//   elapsed time, repeated ticks and file order never create one.
// - It holds only the current exceptions, so it never outgrows the plans; it is written (0600,
//   atomically, never through a symlink) only when a transition happened.
// - `epoch` is random per cursor: a missing, corrupt, foreign, oversized (16 MiB) or linked file
//   restarts at 0 in a new epoch, with a note, so readers never compare numbers across a restart.
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { readRegular } from "./plans.ts";
import { writeAtomic } from "./state.ts";

const CURSOR = ".supervision.cursor.json";
const MAX_BYTES = 16 * 1024 * 1024;
const EPOCH = pythonRegex(String.raw`^[0-9a-f]{16}\Z`);

export interface CursorRow {
  plan: string;
  item: string | null;
  thread: string | null;
  classification: string;
}

interface CursorEntry {
  classification: string;
  n: number;
  since: string;
}

export interface Cursor {
  epoch: string;
  cursor: number;
  keys: Map<string, CursorEntry>;
}

const fresh = (): Cursor => ({ epoch: randomBytes(8).toString("hex"), cursor: 0, keys: new Map() });

function parse(text: string): Cursor | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof data !== "object" || data === null) return undefined;
  const { v, epoch, cursor, keys } = data as Record<string, unknown>;
  const valid = v === 1 && typeof epoch === "string" && EPOCH.test(epoch);
  if (!valid || typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0)
    return undefined;
  if (typeof keys !== "object" || keys === null) return undefined;
  const entries = new Map<string, CursorEntry>();
  for (const [key, value] of Object.entries(keys)) {
    const [classification, n, since] = Array.isArray(value) ? (value as unknown[]) : [];
    if (typeof classification !== "string" || typeof since !== "string") return undefined;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > cursor) return undefined;
    entries.set(key, { classification, n, since });
  }
  return { epoch, cursor, keys: entries };
}

/** The stored cursor, or a fresh one; a note says why a stored cursor was not usable. */
export function readCursor(dir: string): { cursor: Cursor; note?: string } {
  const path = join(dir, CURSOR);
  let reason: string;
  try {
    const read = readRegular(path, MAX_BYTES);
    const cursor = "bytes" in read ? parse(read.bytes.toString("utf8")) : undefined;
    if (cursor !== undefined) return { cursor };
    reason =
      "bytes" in read
        ? "it is not a valid v1 cursor"
        : `it is not a regular file of at most ${MAX_BYTES} bytes`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { cursor: fresh() };
    reason = "it could not be read";
  }
  return {
    cursor: fresh(),
    note: `reset the observer cursor ${path}: ${reason}; remove it if this repeats`,
  };
}

/** The cursor after this tick's exceptions, and whether any transition happened. */
export function advanceCursor(
  cursor: Cursor,
  rows: readonly CursorRow[],
  since: string,
): { cursor: Cursor; changed: boolean } {
  const current = new Map<string, string>();
  for (const row of rows)
    current.set(JSON.stringify([row.plan, row.item, row.thread]), row.classification);
  const keys = new Map<string, CursorEntry>();
  let n = cursor.cursor;
  let changed = current.size !== cursor.keys.size;
  for (const key of [...current.keys()].sort()) {
    const classification = current.get(key) ?? "";
    const old = cursor.keys.get(key);
    if (old?.classification === classification) keys.set(key, old);
    else {
      n += 1;
      changed = true;
      keys.set(key, { classification, n, since });
    }
  }
  return { cursor: { epoch: cursor.epoch, cursor: n, keys }, changed };
}

export function writeCursor(dir: string, cursor: Cursor): void {
  const keys = [...cursor.keys].map(([key, entry]): [string, [string, number, string]] => [
    key,
    [entry.classification, entry.n, entry.since],
  ]);
  const data = { v: 1, epoch: cursor.epoch, cursor: cursor.cursor, keys: Object.fromEntries(keys) };
  writeAtomic(join(dir, CURSOR), JSON.stringify(data) + "\n");
}
