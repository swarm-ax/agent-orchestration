// The supervisor's observer cursor (#615, W2-23 item 17): `<plans dir>/.supervision.cursor.json`
// numbers each exception transition, so a digest reader can tell new exceptions from known ones.
// - A key is `[plan, item, thread]` (`[plan, null, null]` for an unparsed plan); its value is its
//   classification, transition number and start instant. Numbers are assigned in key order (code
//   points) only when a key appears or changes classification, never for time, reruns or order.
// - It holds only the current exceptions and is written (0600, atomically, never through a
//   symlink) only when a transition happened. It stays under its fixed 16 MiB read limit, so a
//   written cursor always reads back: past it, held entries are kept and new exceptions stay
//   unnumbered, with `truncated: true` and a note per tick (evicting the oldest instead would
//   renumber them as new on every tick).
// - `epoch` is random per cursor and readers never compare numbers across epochs. A corrupt,
//   foreign, oversized or linked file restarts at 0 in a new epoch with one note, and is written
//   on the next advance; so is a number that would pass MAX_SAFE_INTEGER.
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { readRegular } from "./plans.ts";
import { writeAtomic } from "./state.ts";

const CURSOR = ".supervision.cursor.json";
const MAX_BYTES = 16 * 1024 * 1024;
const ENTRY_BYTES = MAX_BYTES - 1024; // room for the header around the entries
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

type Pair = [string, [string, number, string]];

export interface Cursor {
  epoch: string;
  cursor: number;
  keys: Map<string, CursorEntry>;
  /** Some current exceptions did not fit and are not numbered. */
  truncated: boolean;
  /** Read back from a file that could not be used: the next advance writes it. */
  reset: boolean;
}

const fresh = (): Cursor => ({
  epoch: randomBytes(8).toString("hex"),
  cursor: 0,
  keys: new Map(),
  truncated: false,
  reset: false,
});

const pair = ([key, e]: [string, CursorEntry]): Pair => [key, [e.classification, e.n, e.since]];

/** The `keys` object of a stored cursor; undefined when any entry is not valid. */
function entriesOf(keys: object, cursor: number): Map<string, CursorEntry> | undefined {
  const entries = new Map<string, CursorEntry>();
  for (const [key, value] of Object.entries(keys)) {
    const [classification, n, since] = Array.isArray(value) ? (value as unknown[]) : [];
    if (typeof classification !== "string" || typeof since !== "string") return undefined;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > cursor) return undefined;
    entries.set(key, { classification, n, since });
  }
  return entries;
}

function parse(text: string): Cursor | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof data !== "object" || data === null) return undefined;
  const { v, epoch, cursor, keys, truncated = false } = data as Record<string, unknown>;
  const valid = v === 1 && typeof epoch === "string" && EPOCH.test(epoch);
  if (!valid || typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0)
    return undefined;
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) return undefined;
  const entries = typeof truncated === "boolean" ? entriesOf(keys, cursor) : undefined;
  if (entries === undefined || typeof truncated !== "boolean") return undefined;
  return { epoch, cursor, keys: entries, truncated, reset: false };
}

/** The stored cursor, or a fresh one (`absent` when no file); a note says why it was not usable. */
export function readCursor(dir: string): { cursor: Cursor; note?: string; absent?: true } {
  const path = join(dir, CURSOR);
  let reason: string;
  try {
    const read = readRegular(path, MAX_BYTES);
    const cursor = "bytes" in read ? parse(read.bytes.toString("utf8")) : undefined;
    if (cursor !== undefined) return { cursor };
    const shape = `it is not a regular file of at most ${MAX_BYTES} bytes`;
    reason = "bytes" in read ? "it is not a valid v1 cursor" : shape;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { cursor: fresh(), absent: true };
    reason = "it could not be read";
  }
  return {
    cursor: { ...fresh(), reset: true },
    note: `reset the observer cursor ${path}: ${reason}; remove it if this repeats`,
  };
}

/** The cursor after this tick's exceptions, whether to write it, and a note on a restart or cap. */
export function advanceCursor(
  cursor: Cursor,
  rows: readonly CursorRow[],
  since: string,
): { cursor: Cursor; changed: boolean; note?: string } {
  const current = new Map<string, string>();
  for (const row of rows)
    current.set(JSON.stringify([row.plan, row.item, row.thread]), row.classification);
  const overflow = cursor.cursor > Number.MAX_SAFE_INTEGER - current.size;
  const base = overflow ? fresh() : cursor;
  const kept = new Map<string, CursorEntry>();
  const added: string[] = [];
  let size = 0;
  let dropped = 0;
  const keep = (key: string, entry: CursorEntry): boolean => {
    size += Buffer.byteLength(JSON.stringify(pair([key, entry])));
    if (size > ENTRY_BYTES) dropped += 1;
    else kept.set(key, entry);
    return size <= ENTRY_BYTES;
  };
  for (const key of [...current.keys()].sort()) {
    const old = base.keys.get(key);
    if (old === undefined || old.classification !== current.get(key)) added.push(key);
    else keep(key, old);
  }
  let n = base.cursor;
  for (const key of added)
    if (keep(key, { classification: current.get(key) ?? "", n: n + 1, since })) n += 1;
  const keys = new Map([...kept].sort(([a], [b]) => (a < b ? -1 : 1)));
  const truncated = dropped > 0;
  const counts = n !== cursor.cursor || keys.size !== cursor.keys.size;
  const changed = cursor.reset || overflow || counts || truncated !== cursor.truncated;
  const notes: string[] = [];
  if (overflow)
    notes.push("the observer cursor ran out of transition numbers; restarted in a new epoch");
  if (truncated)
    notes.push(
      `the observer cursor is full at ${MAX_BYTES} bytes; ${dropped} exception(s) stay unnumbered until others resolve`,
    );
  const next = { epoch: base.epoch, cursor: n, keys, truncated, reset: false };
  return { cursor: next, changed, ...(notes.length > 0 ? { note: notes.join("; ") } : {}) };
}

export function writeCursor(dir: string, cursor: Cursor): void {
  const { epoch, truncated } = cursor;
  const keys = Object.fromEntries([...cursor.keys].map(pair));
  const data = { v: 1, epoch, cursor: cursor.cursor, ...(truncated ? { truncated } : {}), keys };
  writeAtomic(join(dir, CURSOR), JSON.stringify(data) + "\n");
}
