// Conversation snapshot validation for the local tick: `_conversation_snapshot` in
// skills/agent-orchestration/scripts/orch_snapshot.py. Rows that fail are skipped with a note.
import { pythonRegex } from "../parity/regex.ts";
import type { ConversationRow } from "./model.ts";
import { parseInstant } from "./text.ts";

const STATUSES = new Set(["queued", "running", "waiting", "idle", "unknown"]);
const OUTCOMES = new Set(["unknown", "completed", "failed", "interrupted", "cancelled", "quota"]);
const WAIT_KINDS = new Set([null, undefined, "command", "approval", "provider-reset"]);
const WAITING_ON = new Set(["work", "external"]);
const WORK_TYPE = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const CODEX_ID = pythonRegex(
  String.raw`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z`,
);
// Python `str.isprintable()` without whitespace, commas or pipes.
const THREAD_ID = pythonRegex(String.raw`^[^\p{C}\p{Z}\s,|]+\Z`, "u");

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `_thread_id`: a printable ID of at most `maxChars` code points, without spaces, `,` or `|`. */
export function threadId(value: unknown, maxChars: number): value is string {
  if (typeof value !== "string") return false;
  const length = Array.from(value).length;
  return length > 0 && length <= maxChars && THREAD_ID.test(value);
}

function stamp(value: unknown): boolean {
  return value === null || value === undefined || parseInstant(value)?.offset === true;
}

function valid(row: Row): boolean {
  const workType = row.work_type;
  return (
    STATUSES.has(row.status as string) &&
    OUTCOMES.has(row.last_run_outcome as string) &&
    Object.hasOwn(row, "last_activity_at") &&
    stamp(row.last_activity_at) &&
    stamp(row.reset_at) &&
    WAIT_KINDS.has(row.wait_kind as string) &&
    (!Object.hasOwn(row, "waiting_on") || WAITING_ON.has(row.waiting_on as string)) &&
    (!Object.hasOwn(row, "pending_background_work") ||
      typeof row.pending_background_work === "boolean") &&
    (!Object.hasOwn(row, "work_type") || (typeof workType === "string" && WORK_TYPE.test(workType)))
  );
}

export interface Snapshot {
  threads: ConversationRow[];
  listing: { coverage?: string; harness?: string };
  notes: string[];
}

/** Valid rows keyed once by ID; a duplicated ID drops every row for it. Throws on a bad shape. */
export function readSnapshot(data: unknown, maxChars: number): Snapshot {
  const rows = isRow(data) ? data.threads : undefined;
  if (!Array.isArray(rows)) throw new TypeError("provide readable conversation snapshot JSON");
  const threads = new Map<string, ConversationRow>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  let invalid = 0;
  for (const raw of rows) {
    const row: Row = isRow(raw) ? raw : {};
    const tid = row.id;
    if (!threadId(tid, maxChars) || (row.harness === "codex" && !CODEX_ID.test(tid))) {
      invalid += 1;
    } else if (seen.has(tid)) {
      duplicates.add(tid);
      threads.delete(tid);
    } else {
      seen.add(tid);
      if (valid(row)) threads.set(tid, row as unknown as ConversationRow);
      else invalid += 1;
    }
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
  const listing = isRow(data) && isRow(data.listing) ? data.listing : {};
  // Python drops an open listing claim when any row was skipped.
  const trusted = notes.length > 0 && listing.coverage === "open" ? {} : listing;
  return { threads: [...threads.values()], listing: trusted, notes };
}
