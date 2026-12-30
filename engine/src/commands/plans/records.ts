import { basename } from "node:path";

import { pyStrip } from "../../commands-plans/types.ts";
import { pyRepr } from "../../core/entry.ts";
import { pyPrintable, utf8 } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  forgeRefNumber,
  isBareRefNumber,
  labels,
  ownerThreadOf,
  pauseRepoOf,
  refKey,
  sameRef,
  stripUrlCredentials,
} from "../../plan-catalog/pauses.ts";
import { readRegularFile, lstatSync } from "../../regular-file.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { quoted } from "./hold-args.ts";
import { rstrip, type Plan } from "./plan-file.ts";
import { itemsLayout, unescape, type Layout, type Row } from "./table.ts";

const MARKER = "<!-- orch:paused ";
const END = " -->";
const ESCAPES = new Map([
  ['"', '\\"'],
  ["\\", "\\\\"],
  ["\n", "\\n"],
  ["\r", "\\r"],
  ["\t", "\\t"],
  ["\b", "\\b"],
  ["\f", "\\f"],
]);

export type Records = Map<string, string>;

// A Ref cell no pause lookup can match to a row ID.
const THREAD = pythonRegex(String.raw`^threads?\Z`);
const LOCAL_REF = pythonRegex(String.raw`^(?:#[0-9]+|-)?\Z`);

export type SnapshotThread = {
  id: string;
  ref: string;
  harness: string | undefined;
  state: string;
  role: string;
};

export type PauseSnapshot = {
  ownerThread: string | undefined;
  threads: Map<string, SnapshotThread>;
};

export const CLOSED_STATES = new Set([
  "closed",
  "complete",
  "completed",
  "done",
  "landed",
  "merged",
  "cancelled",
  "canceled",
  "aborted",
]);
const OPEN_STATES = new Set(["queued", "running", "waiting", "idle", "held", "quota"]);
const VALID_ROLES = new Set(["implementer", "reviewer", "orchestrator"]);
const STALL_WAIT_KINDS = new Set(["command", "approval", "provider-reset"]);
const WORK_TYPE_FULL = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const SIGNAL_NAME = pythonRegex(String.raw`^[\w.-]+\Z`);
const SUSPICIOUS_REPO = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`,
  "i",
);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyStr = (v: unknown): v is string => typeof v === "string" && pyStrip(v) !== "";
const hasKey = (o: Record<string, unknown>, k: string): boolean => Object.hasOwn(o, k);

function parseSnapshotThread(entry: unknown): SnapshotThread | undefined {
  if (
    !isPlainObject(entry) ||
    !nonEmptyStr(entry.id) ||
    !nonEmptyStr(entry.ref) ||
    !nonEmptyStr(entry.state)
  )
    return undefined;
  if (!OPEN_STATES.has(entry.state) && !CLOSED_STATES.has(entry.state)) return undefined;
  if (typeof entry.role !== "string" || !VALID_ROLES.has(entry.role)) return undefined;
  if (
    hasKey(entry, "work_type") &&
    (typeof entry.work_type !== "string" || !WORK_TYPE_FULL.test(entry.work_type))
  )
    return undefined;
  if (
    hasKey(entry, "wait_kind") &&
    (typeof entry.wait_kind !== "string" || !STALL_WAIT_KINDS.has(entry.wait_kind))
  )
    return undefined;
  for (const key of ["notifies", "pending_work"]) {
    if (hasKey(entry, key) && typeof entry[key] !== "boolean") return undefined;
  }
  const harness = typeof entry.harness === "string" ? entry.harness : undefined;
  return { id: entry.id, ref: entry.ref, harness, state: entry.state, role: entry.role };
}

export function pauseLayout(plan: Plan): Layout | undefined {
  return itemsLayout(plan, true);
}

/**
 * `orch_pause._records`: the one `<!-- orch:paused {...} -->` line inside Current state. A broken
 * record makes the oracle raise, so it defers here; a legal one is read into an ordered map.
 */
export function readRecords(plan: Plan): { index: number | undefined; records: Records } {
  const [start, end] = plan.span ?? [0, 0];
  const found: Array<[number, string]> = [];
  for (let at = start + 1; at < end; at++) {
    const line = rstrip(plan.plain[at] ?? "");
    if (line.startsWith(MARKER)) found.push([at, line]);
  }
  const first = found[0];
  if (first === undefined) return { index: undefined, records: new Map() };
  if (found.length > 1 || !first[1].endsWith(END)) return invalidPause(plan.path);
  const parsed = parseRecordJson(first[1].slice(MARKER.length, first[1].length - END.length));
  if (!isPlainObject(parsed)) return invalidPause(plan.path);
  const records: Records = new Map();
  for (const [key, reason] of Object.entries(parsed)) {
    const scoped = key === "plan" || key.startsWith("item ") || key.startsWith("ref ");
    if (!scoped || typeof reason !== "string") return invalidPause(plan.path);
    pyPrintable(key); // A JSON escape can name text absent from the plan bytes.
    records.set(key, reason);
  }
  return { index: first[0], records };
}

function parseRecordJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function invalidPause(path: string): never {
  return finish(
    handled(1, [
      `error: cannot check owner pause scope in ${pyRepr(path)}`,
      `action: \${EDITOR:-vi} ${quoted(path)}`,
    ]),
  );
}

/** `json.dumps(records, ensure_ascii=True)` with `--` written as `\u002d\u002d`. */
function dumpRecords(records: Records): string {
  const quote = (text: string): string => {
    let out = '"';
    for (let at = 0; at < text.length; at++) {
      const char = text[at] ?? "";
      const code = char.charCodeAt(0);
      const plain = code >= 0x20 && code <= 0x7e && char !== '"' && char !== "\\";
      out += plain ? char : (ESCAPES.get(char) ?? "\\u" + code.toString(16).padStart(4, "0"));
    }
    return out + '"';
  };
  const body = [...records].map(([key, reason]) => `${quote(key)}: ${quote(reason)}`);
  return `{${body.join(", ")}}`.replaceAll("--", "\\u002d\\u002d");
}

export const recordLine = (records: Records, eol: string): string =>
  `${MARKER}${dumpRecords(records)}${END}${eol}`;

const withoutMd = (path: string): string => (path.endsWith(".md") ? path.slice(0, -3) : path);

/** The first Thread(s) column that an earlier Items field did not claim. */
export function threadsOf(layout: Layout | undefined): (row: Row) => string[] {
  const used = new Set(layout?.columns.values());
  const index =
    layout?.head.findIndex((cell, at) => !used.has(at) && THREAD.test(cell.toLowerCase())) ?? -1;
  return (row) => {
    const cell = unescape(row.cells[index] ?? "");
    return cell === "" ? [] : cell.split(",").map((thread) => pyStrip(thread));
  };
}

/** Reads `<plan>.threads.json` if present; empty snapshot when absent. */
export function readPauseSnapshot(planPath: string): PauseSnapshot {
  const path = withoutMd(planPath) + ".threads.json";
  if (isAbsent(path)) return { ownerThread: undefined, threads: new Map() };
  const info = lstatSync(path);
  if (!info.isFile() || info.size > MAX_BYTES) deferNow("a pause lists child threads");
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8.decode(readRegularFile(path)));
  } catch {
    return deferNow("a pause lists child threads");
  }
  if (!isPlainObject(parsed)) return deferNow("a pause lists child threads");
  const raw = parsed.threads;
  if (
    typeof parsed.repo !== "string" ||
    parsed.repo === "" ||
    parsed.repo === "unknown" ||
    SUSPICIOUS_REPO.test(parsed.repo) ||
    !Array.isArray(raw)
  )
    return deferNow("a pause lists child threads");
  const known = new Map<string, SnapshotThread>();
  for (const entry of raw) {
    const thread = parseSnapshotThread(entry);
    if (thread === undefined || known.has(thread.id))
      return deferNow("a pause lists child threads");
    known.set(thread.id, thread);
  }
  let ownerThread: string | undefined;
  if (hasKey(parsed, "owner_thread")) {
    if (typeof parsed.owner_thread !== "string" || !known.has(parsed.owner_thread))
      return deferNow("a pause lists child threads");
    ownerThread = parsed.owner_thread;
  }
  if (hasKey(parsed, "signals")) {
    if (
      !Array.isArray(parsed.signals) ||
      !parsed.signals.every((name) => typeof name === "string" && SIGNAL_NAME.test(name))
    )
      return deferNow("a pause lists child threads");
  }
  return { ownerThread, threads: known };
}

export function displayKey(key: string): string {
  return key.startsWith("ref ") ? displayRefKey(key) : key;
}

/** Existing record keys matching `key` (`orch_pause._matching_keys`). */
export function matchingKeys(plan: Plan, key: string, records: Records): string[] {
  if (records.has(key)) return [key];
  if (!key.startsWith("ref ")) return [];
  const repo = pauseRepoOf(plan.plain, plan.span);
  return [...records.keys()].filter(
    (existing) =>
      existing.startsWith("ref ") && sameRef(key.slice(4), refKey(existing.slice(4), repo)),
  );
}

function displayRefKey(key: string): string {
  try {
    return "ref " + stripUrlCredentials(key.slice(4));
  } catch {
    return "ref <invalid URL>";
  }
}

/** `_hold` without the `hold ... until` frame: `plan <slug>`, `item <slug>/<id>`, or `ref <slug>/<ref>`. */
export function scopeOf(path: string, key: string): string {
  const shownKey = key.startsWith("ref ") ? displayRefKey(key) : key;
  const slug = basename(withoutMd(path));
  const [kind = "", ...rest] = shownKey.split(" ");
  const value = rest.join(" ");
  return `${kind} ${slug}` + (value === "" ? "" : `/${value}`);
}

export const holdOf = (path: string, key: string): string =>
  `hold ${scopeOf(path, key)} until the owner resumes it`;

type IndexedRow = { index: number; row: Row };
type FirstRef = { index: number; key: string };

function pushIndexedRow(map: Map<string, IndexedRow[]>, key: string, entry: IndexedRow): void {
  const list = map.get(key);
  if (list === undefined) {
    map.set(key, [entry]);
  } else if (list[list.length - 1]?.index !== entry.index) {
    list.push(entry);
  }
}

function mergeIndexedRows(a: IndexedRow[], b: IndexedRow[]): Row[] {
  const out: Row[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ai = a[i];
    const bj = b[j];
    if (ai === undefined || bj === undefined) break;
    if (ai.index < bj.index) {
      out.push(ai.row);
      i += 1;
    } else if (bj.index < ai.index) {
      out.push(bj.row);
      j += 1;
    } else {
      out.push(ai.row);
      i += 1;
      j += 1;
    }
  }
  while (i < a.length) {
    const ai = a[i++];
    if (ai !== undefined) out.push(ai.row);
  }
  while (j < b.length) {
    const bj = b[j++];
    if (bj !== undefined) out.push(bj.row);
  }
  return out;
}

function buildRefIndex(
  records: Records,
  repo: string | undefined,
): { exact: Map<string, FirstRef>; numbers: Map<string, FirstRef> } {
  const exact = new Map<string, FirstRef>();
  const numbers = new Map<string, FirstRef>();
  let index = 0;
  for (const key of records.keys()) {
    if (!key.startsWith("ref ")) continue;
    const candidate = refKey(key.slice(4), repo);
    const entry = { index, key };
    index += 1;
    if (!exact.has(candidate)) exact.set(candidate, entry);
    const num = forgeRefNumber(candidate);
    if (num !== undefined && !numbers.has(num)) numbers.set(num, entry);
  }
  return { exact, numbers };
}

function pickFirst(
  current: FirstRef | undefined,
  next: FirstRef | undefined,
): FirstRef | undefined {
  if (next === undefined) return current;
  return current === undefined || next.index < current.index ? next : current;
}

/**
 * Builds an O(N + P) matcher for `orch_pause.pause_scope(plan, ref=...)` without thread or
 * repository aliases, so callers checking many rows avoid rebuilding row labels per query.
 */
export function pauseMatcher(
  file: Plan,
  layout: Layout | undefined,
  records: Records,
): (target: string) => string | undefined {
  if (records.size === 0) return () => undefined;
  if (records.has("plan")) return () => "plan";
  const repo = pauseRepoOf(file.plain, file.span);
  const refCol = layout?.columns.get("ref") ?? -1;
  const rows = layout?.rows ?? [];
  const refIndex = buildRefIndex(records, repo);
  const rowFirstRef = new Map<Row, FirstRef | undefined>();
  const exactRows = new Map<string, IndexedRow[]>();
  const numberRows = new Map<string, IndexedRow[]>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === undefined) continue;
    const entry = { index: i, row };
    const found = labels(row.id, unescape(row.cells[refCol] ?? ""), repo);
    let first: FirstRef | undefined;
    for (const label of found) {
      pushIndexedRow(exactRows, label, entry);
      const num = forgeRefNumber(label);
      if (num !== undefined) pushIndexedRow(numberRows, num, entry);
      first = pickFirst(first, refIndex.exact.get(label));
    }
    rowFirstRef.set(row, first);
  }
  return (target: string): string | undefined => {
    const query = refKey(target, repo);
    const matched =
      query === ""
        ? []
        : isBareRefNumber(query)
          ? mergeIndexedRows(exactRows.get(query) ?? [], numberRows.get(query) ?? [])
          : (exactRows.get(query)?.map((entry) => entry.row) ?? []);
    for (const row of matched) {
      const key = `item ${row.id}`;
      if (records.has(key)) return key;
    }
    let best = pickFirst(undefined, refIndex.exact.get(query));
    if (isBareRefNumber(query)) best = pickFirst(best, refIndex.numbers.get(query));
    for (const row of matched) best = pickFirst(best, rowFirstRef.get(row));
    return best?.key;
  };
}

function rowMatchesRefOrThread(
  row: Row,
  refCol: number,
  query: string,
  thread: string | undefined,
  rowThreads: (row: Row) => string[],
  repo: string | undefined,
): boolean {
  if (thread !== undefined && thread !== "" && rowThreads(row).includes(thread)) return true;
  if (query === "") return false;
  for (const label of labels(row.id, unescape(row.cells[refCol] ?? ""), repo)) {
    if (sameRef(query, label)) return true;
  }
  return false;
}

/** Python `orch_pause.pause_scope(plan, ref=..., thread=...)` without repository aliases. */
export function pauseScope(
  file: Plan,
  layout: Layout | undefined,
  records: Records,
  target: string,
  thread?: string,
): string | undefined {
  if (thread === undefined || thread === "") return pauseMatcher(file, layout, records)(target);
  if (records.size === 0) return undefined;
  if (records.has("plan")) return "plan";
  const repo = pauseRepoOf(file.plain, file.span);
  const query = refKey(target, repo);
  const refCol = layout?.columns.get("ref") ?? -1;
  const rowThreads = threadsOf(layout);
  const matched = (layout?.rows ?? []).filter((row) =>
    rowMatchesRefOrThread(row, refCol, query, thread, rowThreads, repo),
  );
  for (const row of matched) {
    const key = `item ${row.id}`;
    if (records.has(key)) return key;
  }
  const refs = new Set<string>();
  for (const row of matched) {
    for (const label of labels(row.id, unescape(row.cells[refCol] ?? ""), repo)) refs.add(label);
  }
  for (const key of records.keys()) {
    if (!key.startsWith("ref ")) continue;
    const candidate = refKey(key.slice(4), repo);
    if (refs.has(candidate) || sameRef(query, candidate)) return key;
  }
  return undefined;
}

export function normalizedRefKey(plan: Plan, trimmed: string): string {
  return `ref ${refKey(trimmed, pauseRepoOf(plan.plain, plan.span))}`;
}

export function remainingPauseHold(plan: Plan, records: Records, target: string): string {
  const space = target.indexOf(" ");
  const remaining = pauseScope(plan, pauseLayout(plan), records, target.slice(space + 1));
  return remaining === undefined ? "none" : holdOf(plan.path, remaining);
}

function planScopeMatches(
  file: Plan,
  layout: Layout | undefined,
  ref: string,
  query: string,
  thread: string,
  repo: string | undefined,
): boolean {
  if (ref === basename(withoutMd(file.path))) return true;
  const owner = file.span === undefined ? undefined : ownerThreadOf(file.plain, file.span);
  if (thread !== "" && thread === owner) return true;
  const refCol = layout?.columns.get("ref") ?? -1;
  const rowThreads = threadsOf(layout);
  return (layout?.rows ?? []).some((row) =>
    rowMatchesRefOrThread(row, refCol, query, thread, rowThreads, repo),
  );
}

/** Python `orch_pause._matching_scope` over item rows and thread snapshots. */
export function matchingPauseScope(
  file: Plan,
  layout: Layout | undefined,
  records: Records,
  ref: string,
  thread: string,
  snapshot: () => ReadonlyMap<string, SnapshotThread>,
): string | undefined {
  if (records.size === 0) return undefined;
  const repo = pauseRepoOf(file.plain, file.span);
  const query = refKey(ref, repo);
  const key = pauseScope(file, layout, records, ref, thread);
  if (
    key !== undefined &&
    (key !== "plan" || planScopeMatches(file, layout, ref, query, thread, repo))
  )
    return key;
  if (ref === "" && thread === "") return undefined;
  for (const child of snapshot().values()) {
    const matchesChild =
      (thread !== "" && thread === child.id) ||
      (query !== "" && sameRef(query, refKey(child.ref, repo)));
    if (!matchesChild) continue;
    const scope = pauseScope(file, layout, records, child.ref, child.id);
    if (scope !== undefined) return scope;
  }
  return undefined;
}

/** The pause records `plan_hold` can apply by item ID alone: plan and item scopes over local refs. */
export function itemHolds(file: Plan, layout: Layout | undefined): Records {
  const { records } = readRecords(file);
  if (records.size === 0) return records;
  const ref = layout?.columns.get("ref") ?? -1;
  const rows = layout?.rows ?? [];
  const foreign = rows.some((row) => !LOCAL_REF.test(row.cells[ref] ?? ""));
  if (foreign || [...records.keys()].some((key) => key.startsWith("ref ")))
    deferNow("pause records need ref matching");
  return records;
}

export const held = (records: Records, id: string): boolean =>
  records.has("plan") || records.has(`item ${id}`);

// `orch_item_dispatch._dispatch_receipts` for launch and completion records. Python only asks that
// the fields be strings; `item` and `step` are printed, so those stay printable text.
const MAX_BYTES = 1024 * 1024;
const REQUEST_KEY = pythonRegex(String.raw`^(?:launch|complete|milestone)-[0-9a-f]{32}\Z`);
const RETIRED = ["item closed", "no child found"];

export type Request = { key: string; item: string; step: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCanonicalIndexKey = (key: string): boolean => {
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n <= 0xfffffffe && String(n) === key;
};

const isStringMap = (value: unknown): boolean =>
  isRecord(value) &&
  Object.entries(value).every(([k, v]) => !isCanonicalIndexKey(k) && typeof v === "string");

function request(key: string, record: unknown): Request | undefined {
  const fields = new Map<string, unknown>(
    isRecord(record) ? Object.entries(record).filter(([, value]) => value !== undefined) : [],
  );
  const [item, step, applied, retired] = ["item", "step", "applied", "retired"].map((name) =>
    fields.get(name),
  );
  const optional = ["thread", "harness", "run", "repo"].filter((name) => fields.has(name));
  const needed = key.startsWith("complete-") ? ["target", "thread"] : [];
  const texts = ["item", "step", "state", ...optional, ...needed].map((name) => fields.get(name));
  const milestoneFields = ["event", "before", "changes", "report"];
  const badMilestone = key.startsWith("milestone-")
    ? typeof fields.get("report") !== "boolean" ||
      !["event", "before", "changes"].every((name) => isStringMap(fields.get(name)))
    : milestoneFields.some((name) => fields.has(name));
  if (
    !REQUEST_KEY.test(key) ||
    !texts.every((value) => typeof value === "string") ||
    !pyPrintable(String(item)) ||
    !pyPrintable(String(step)) ||
    badMilestone ||
    (fields.has("applied") && typeof applied !== "boolean") ||
    (fields.has("retired") && (typeof retired !== "string" || !RETIRED.includes(retired)))
  )
    return deferNow("dispatch receipt needs Python");
  return fields.has("thread") || fields.has("retired")
    ? undefined
    : { key, item: String(item), step: String(step) };
}

export function readReceipts(plan: string): Record<string, unknown> {
  const path = `${plan}.dispatch.json`;
  if (isAbsent(path)) return {};
  const info = lstatSync(path);
  if (!info.isFile() || info.size > MAX_BYTES) deferNow("dispatch receipts are not a plain file");
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8.decode(readRegularFile(path)));
  } catch {
    return deferNow("dispatch receipts need Python");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    deferNow("invalid dispatch receipts");
  return parsed as Record<string, unknown>;
}

export function pendingRequests(parsed: Record<string, unknown>): Request[] {
  return Object.entries(parsed).flatMap(([key, record]) => request(key, record) ?? []);
}

export function openRequests(plan: string): Request[] {
  return pendingRequests(readReceipts(plan));
}
