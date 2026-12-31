import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { pythonRegex } from "../parity/regex.ts";
import type { Notice } from "./store.ts";

type Input = {
  dir: string;
  database: string | null;
  notice: Notice;
  now: number;
  /** Fresh evidence for this notice, supplied by the caller, including confirmed unavailability. */
  forge: "unknown" | "current" | "requeued" | "head-changed";
};

type Decision =
  | {
      action: "hold";
      reason: "disabled" | "batch" | "forge" | "question" | "listener" | "snapshot-unreadable";
    }
  | { action: "drop"; reason: "target-archived" }
  | { action: "suppress"; reason: "obsolete" | "wait" | "watch" }
  | { action: "send"; reason: "unheard" | "snapshot-unreadable" };

type Listener = {
  active: boolean;
  watched: boolean;
  runAt: number | null;
};
type Snapshot =
  | { target: "gone" | "unknown" | "question" }
  | { target: "clear"; listener: Listener | null };

const UUID = pythonRegex(String.raw`^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z`);
const P = "orchestration_v2_projection_";
const BATCH = 10_000;
const MARGIN = 45_000;
const EXIT_LEAD = 15_000;

function readReceipt(dir: string, notice: Notice): unknown {
  const { id, outcome } = notice;
  if (!UUID.test(id) || !["dequeued", "head-changed", "closed"].includes(outcome)) return null;
  const folder = join(dir, "wait-exited");
  if (!lstatSync(folder).isDirectory()) return null;
  const fd = openSync(
    join(folder, `${id}.${outcome}.json`),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 16_384) return null;
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function recentExit({ dir, notice, now }: Input, detected: number): number | null {
  try {
    const receipt = readReceipt(dir, notice);
    if (
      !object(receipt) ||
      receipt["id"] !== notice.id ||
      receipt["thread"] !== notice.thread ||
      typeof receipt["repo"] !== "string" ||
      receipt["repo"].toLowerCase() !== notice.repo.toLowerCase() ||
      receipt["pr"] !== notice.pr ||
      receipt["head"] !== notice.head ||
      receipt["outcome"] !== notice.outcome ||
      typeof receipt["exitedAt"] !== "string"
    )
      return null;
    const time = Date.parse(receipt["exitedAt"]);
    return time >= detected - EXIT_LEAD &&
      time <= now &&
      new Date(time).toISOString() === receipt["exitedAt"]
      ? time
      : null;
  } catch {
    // A missing or broken advisory receipt cannot prove the wait was heard.
    return null;
  }
}

// Only scalar answers leave SQLite. Never select a thread, command or request body.
function listener(db: DatabaseSync, notice: Notice): Listener | null {
  const { thread, repo, pr, head, detectedAt } = notice;
  const row = db
    .prepare(`
    SELECT EXISTS (
      SELECT 1 FROM ${P}turn_items WHERE thread_id=? AND type='command_execution'
      AND status IN ('pending','running','waiting')
    ) OR EXISTS (
      SELECT 1 FROM ${P}provider_threads WHERE thread_id=?
      AND json_array_length(payload_json,'$.pendingBackgroundTasks')>0
    ) AS active,
    EXISTS (
      SELECT 1 FROM ${P}threads t CROSS JOIN json_each(t.payload_json,'$.pullRequests') j
      WHERE t.thread_id=? AND json_type(j.value,'$.watch')='object'
      AND json_extract(j.value,'$.source') IS NOT 'stack-dismissed'
      AND json_extract(j.value,'$.repository')=? COLLATE NOCASE
      AND json_extract(j.value,'$.number')=?
      AND json_extract(j.value,'$.watch.headSha') IS ?
      AND json_extract(j.value,'$.watch.startedAt')<=?
    ) AS watched,
    (SELECT max(requested_at) FROM ${P}runs WHERE thread_id=?) AS latest
  `)
    .get(thread, thread, thread, repo, pr, head, detectedAt, thread);
  if (row === undefined) return null;
  const latest = row["latest"];
  const runAt = typeof latest === "string" ? Date.parse(latest) : null;
  if (latest !== null && (runAt === null || !Number.isFinite(runAt))) return null;
  return { active: row["active"] === 1, watched: row["watched"] === 1, runAt };
}

// Do not follow a replacement view into an unrelated table after schema changes.
function projections(db: DatabaseSync, names: string[]): boolean {
  const table = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? AND rootpage>0",
  );
  return names.every((name) => table.get(P + name) !== undefined);
}

function inspect(db: DatabaseSync, notice: Notice): Snapshot {
  db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
  if (!projections(db, ["threads", "runtime_requests"])) return { target: "unknown" };
  const target = db
    .prepare(`SELECT archived_at IS NOT NULL OR deleted_at IS NOT NULL AS gone
      FROM ${P}threads WHERE thread_id=?`)
    .get(notice.thread);
  if (target === undefined) return { target: "unknown" };
  if (target["gone"] === 1) return { target: "gone" };
  const pending = db
    .prepare(`SELECT 1 FROM ${P}runtime_requests
    WHERE thread_id=? AND (kind='user_input' OR kind IS NULL) AND (status='pending' OR status IS NULL) LIMIT 1`)
    .get(notice.thread);
  if (pending !== undefined) return { target: "question" };
  try {
    const available = projections(db, ["provider_threads", "runs", "turn_items"]);
    return { target: "clear", listener: available ? listener(db, notice) : null };
  } catch {
    // Listener schema drift is independent of a successful question check.
    return { target: "clear", listener: null };
  }
}

function snapshot(database: string, notice: Notice): Snapshot {
  try {
    if (!lstatSync(database).isFile()) return { target: "unknown" };
    const db = new DatabaseSync(pathToFileURL(database).href + "?mode=ro", { readOnly: true });
    try {
      return inspect(db, notice);
    } finally {
      db.close();
    }
  } catch {
    return { target: "unknown" };
  }
}

function decide(
  state: Snapshot,
  age: number,
  detected: number,
  exit: number | null,
  now: number,
): Decision {
  switch (state.target) {
    case "gone":
      return { action: "drop", reason: "target-archived" };
    case "unknown":
      return { action: "hold", reason: "snapshot-unreadable" };
    case "question":
      return { action: "hold", reason: "question" };
    case "clear":
      break;
  }
  const evidence = state.listener;
  if (evidence === null)
    return age < MARGIN
      ? { action: "hold", reason: "snapshot-unreadable" }
      : { action: "send", reason: "snapshot-unreadable" };
  const { active, watched, runAt } = evidence;
  if (age < MARGIN && (active || watched || exit !== null))
    return { action: "hold", reason: "listener" };
  if (runAt !== null && runAt <= now) {
    if (exit !== null && runAt >= exit) return { action: "suppress", reason: "wait" };
    if (watched && runAt >= detected) return { action: "suppress", reason: "watch" };
  }
  return { action: "send", reason: "unheard" };
}

/** Read-only advice for one pending event. Never cache it across a send or retry. */
export function queryNotice(input: Input): Decision {
  const { database, notice, now, forge } = input;
  if (database === null) return { action: "hold", reason: "disabled" };
  const detected = Date.parse(notice.detectedAt);
  const age = now - detected;
  if (!Number.isFinite(age) || age < BATCH) return { action: "hold", reason: "batch" };
  if (forge === "unknown") return { action: "hold", reason: "forge" };
  if (notice.outcome === "dequeued" && (forge === "requeued" || forge === "head-changed"))
    return { action: "suppress", reason: "obsolete" };
  const exit = recentExit(input, detected);
  return decide(snapshot(database, notice), age, detected, exit, now);
}
