import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { isThreadId, THREAD_ID_MAX } from "./args.ts";
import { readJson } from "./read.ts";
import { absent } from "./sandbox.ts";

export type Json = Record<string, unknown>;
/** One listing file: the file's object, the object holding `threads`, and its rows. */
export type Page = { data: Json; listing: Json; rows: unknown[] };
/** A refusal the oracle prints as `error: 1 problem(s); action: ...`; empty means an OSError. */
export type Fault = { fault: string };
export const UNREADABLE = "";

const STATUSES = new Map([
  ...["preparing", "starting", "queued"].map((name) => [name, "queued"] as const),
  ...["running", "waiting", "idle"].map((name) => [name, name] as const),
]);
const OUTCOMES = new Map([
  ...["completed", "failed", "interrupted", "cancelled"].map((name) => [name, name] as const),
  ["rolled_back", "interrupted"] as const,
]);
const CONVERSATION_STATUSES = new Set([...new Set(STATUSES.values()), "unknown"]);
const CONVERSATION_OUTCOMES = new Set([...new Set(OUTCOMES.values()), "unknown", "quota"]);
const WAIT_KINDS = new Set(["command", "approval", "provider-reset"]);
const WAITING_ON = new Set(["work", "external"]);
const workType = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const unicode = pythonRegex(String.raw`[^\x00-\x7f]`);
// Python 3.10 requires extended dates, colon offsets and three or six fractional digits.
const portableStamp = pythonRegex(
  String.raw`^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}[^0-9Z](?!24)[0-9]{2}:[0-5][0-9](?::[0-5][0-9](?:\.[0-9]{3}(?:[0-9]{3})?)?)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`,
);
const yearPrefix = pythonRegex(String.raw`^[0-9]{4}`);
// Without an offset, _ts rejects these even if they name a valid local date and time.
const unzonedStamp = pythonRegex(
  String.raw`^[0-9]{4}(-?)[0-9]{2}\1[0-9]{2}(?:[^0-9Z][0-9]{2}(?::?[0-9]{2}){0,2}(?:[.,][0-9]+)?z?)?\Z`,
);

export const isMap = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const map = (value: unknown): Json => (isMap(value) ? value : {});
export const own = (from: Json, key: string): unknown =>
  Object.hasOwn(from, key) ? from[key] : undefined;
const isInt = (value: unknown): value is number => Number.isInteger(value);

/** `_ts(..., require_offset=True)`: the parsed instant, or undefined without a zone. */
function stamped(value: unknown, t3Snapshot: boolean) {
  if (typeof value === "string" && value.slice(0, -1).includes("Z"))
    deferNow("timestamp form needs Python");
  if (t3Snapshot && typeof value === "string") {
    if (!value.isWellFormed()) deferNow("lone surrogate");
    if (!unicode.test(value) && (!yearPrefix.test(value) || unzonedStamp.test(value)))
      return undefined;
    if (!portableStamp.test(value)) deferNow("timestamp form needs Python");
    // Leave room for an offset while keeping the local time and instant exact in microseconds.
    const year = Number(value.slice(0, 4));
    if (year < 1686 || year > 2254) deferNow("timestamp out of range");
  }
  const at = parseInstant(value);
  return at?.offset === true ? at : undefined;
}

/** Reads every T3 listing in order; the first unreadable file or page without `threads` is the fault. */
export function readPages(paths: readonly string[], read = readJson): Page[] | Fault {
  const pages: Page[] = [];
  for (const path of paths) {
    if (absent(path)) return { fault: UNREADABLE };
    const value = read(path);
    if (value === undefined) return { fault: UNREADABLE };
    const data = map(value);
    const listing = map(Object.hasOwn(data, "structuredContent") ? data.structuredContent : data);
    const rows = own(listing, "threads");
    if (!Array.isArray(rows)) return { fault: "provide t3 listing JSON with a threads array" };
    pages.push({ data, listing, rows });
  }
  return pages;
}

/** `_adapt_listing_row` with the T3 adapter. */
function adapt(thread: Json): Json {
  const raw = own(thread, "status");
  const status = typeof raw === "string" ? raw : "unknown";
  const outcome = OUTCOMES.get(status) ?? "unknown";
  const tasks = own(thread, "pendingBackgroundTasks");
  const blockedWait = own(thread, "blockedOnThreadWait") === true;
  const waiting =
    blockedWait ||
    (Array.isArray(tasks) && tasks.some((task) => own(map(task), "awaited") === true));
  const row: Json = {
    id: own(thread, "threadId") ?? null,
    status: waiting
      ? "waiting"
      : (STATUSES.get(status) ?? (outcome === "unknown" ? "unknown" : "idle")),
    last_activity_at: own(thread, "updatedAt") ?? null,
    last_run_outcome: outcome,
  };
  if (Array.isArray(tasks)) {
    row.pending_background_work = tasks.length > 0;
    if (row.status === "waiting" && !blockedWait && tasks.length > 0) {
      const allTyped = tasks.every((task) => {
        if (!isMap(task)) return false;
        const k = own(task, "kind");
        return typeof k === "string" && k.length > 0;
      });
      if (allTyped) {
        const hasChild = tasks.some((task) => {
          const entry = map(task);
          const child = own(entry, "childThreadId");
          return own(entry, "kind") === "subagent" || (typeof child === "string" && child !== "");
        });
        if (hasChild) row.waiting_on = "work";
        else if (tasks.every((task) => own(map(task), "kind") === "monitor"))
          row.waiting_on = "external";
      }
    }
  }
  return { ...row, harness: "t3" };
}

function later(rank: readonly number[], held: readonly number[]): boolean {
  for (const [at, value] of rank.entries()) {
    const other = held[at] ?? 0;
    if (value !== other) return value > other;
  }
  return false;
}

/** `_t3_listing_rows`: the freshest observation per conversation, then the rows without a valid ID. */
export function t3Rows(pages: readonly Page[], t3Snapshot = false, max = THREAD_ID_MAX): Json[] {
  const best = new Map<string, { rank: number[]; row: Json }>();
  const invalid: Json[] = [];
  for (const entry of pages.flatMap((page) => page.rows)) {
    const row = adapt(map(entry));
    const id = row.id;
    if (typeof id !== "string" || !isThreadId(id, t3Snapshot, max)) {
      invalid.push(row);
      continue;
    }
    const at = stamped(row.last_activity_at, t3Snapshot);
    const rank = [at === undefined ? 0 : 1, at?.micros ?? 0, row.last_activity_at === null ? 1 : 0];
    const held = best.get(id);
    if (held === undefined || later(rank, held.rank)) best.set(id, { rank, row });
  }
  return [...[...best.values()].map((seen) => seen.row), ...invalid];
}

/** `_t3_listing_coverage`: `open` only when the pages chain from cursor 0 to a null `nextCursor`. */
export function coverage(pages: readonly Page[]): "open" | "partial" {
  const edges = new Map<number, number | null>();
  for (const { data, listing, rows } of pages) {
    if (!Object.hasOwn(listing, "nextCursor")) return "partial";
    let cursor = own(data, "cursor");
    if (!Object.hasOwn(data, "cursor")) {
      const total = own(listing, "total");
      if (pages.length !== 1 || !isInt(total) || total !== rows.length) return "partial";
      cursor = 0;
    }
    const next = listing.nextCursor;
    if (!isInt(cursor) || cursor < 0 || edges.has(cursor)) return "partial";
    if (next !== null && (!isInt(next) || next <= cursor)) return "partial";
    edges.set(cursor, next);
  }
  let cursor: number | null = 0;
  while (cursor !== null && edges.has(cursor)) {
    const next: number | null = edges.get(cursor) ?? null;
    edges.delete(cursor);
    cursor = next;
  }
  return cursor === null && edges.size === 0 ? "open" : "partial";
}

/** The checks `_conversation_snapshot` applies to one row whose ID is already valid. */
function validRow(row: Json, t3Snapshot: boolean): boolean {
  const optional = (key: string) => {
    const value = own(row, key);
    return value === null || value === undefined || stamped(value, t3Snapshot) !== undefined;
  };
  const kind = own(row, "wait_kind");
  const waitingOn = own(row, "waiting_on");
  const pending = own(row, "pending_background_work");
  const type = own(row, "work_type");
  return (
    CONVERSATION_STATUSES.has(own(row, "status") as string) &&
    CONVERSATION_OUTCOMES.has(own(row, "last_run_outcome") as string) &&
    Object.hasOwn(row, "last_activity_at") &&
    optional("last_activity_at") &&
    optional("reset_at") &&
    (kind === null || kind === undefined || WAIT_KINDS.has(kind as string)) &&
    (waitingOn === undefined || WAITING_ON.has(waitingOn as string)) &&
    (pending === undefined || typeof pending === "boolean") &&
    (!Object.hasOwn(row, "work_type") || (typeof type === "string" && workType.test(type)))
  );
}

/** `_conversation_snapshot`: the valid rows by ID, and the notes for skipped and duplicate rows. */
export function conversation(
  rows: readonly unknown[],
  t3Snapshot = false,
  max = THREAD_ID_MAX,
): { threads: Json[]; notes: string[] } {
  const threads = new Map<string, Json>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  let invalid = 0;
  for (const entry of rows) {
    const row = map(entry);
    const id = own(row, "id");
    if (typeof id !== "string" || !isThreadId(id, t3Snapshot, max)) {
      invalid++;
      continue;
    }
    if (
      own(row, "harness") === "codex" &&
      !pythonRegex(
        String.raw`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z`,
      ).test(id)
    )
      deferNow("Codex session IDs need Python");
    if (seen.has(id)) {
      duplicates.add(id);
      threads.delete(id);
      continue;
    }
    seen.add(id);
    if (validRow(row, t3Snapshot)) threads.set(id, row);
    else invalid++;
  }
  const notes: string[] = [];
  if (invalid > 0)
    notes.push(
      `skipped ${invalid} invalid snapshot row(s); check IDs, status, outcome, and timestamps`,
    );
  if (duplicates.size > 0)
    notes.push(
      `ignored rows for ${duplicates.size} duplicate conversation ID(s); keep one observation per ID`,
    );
  return { threads: [...threads.values()], notes };
}

/** Python's `json.dumps(..., ensure_ascii=False)` for the strings, booleans, nulls and objects here. */
export function dump(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(dump).join(", ")}]`;
  if (isMap(value))
    return `{${Object.entries(value)
      .map(([key, entry]) => `${JSON.stringify(key)}: ${dump(entry)}`)
      .join(", ")}}`;
  return JSON.stringify(value);
}
