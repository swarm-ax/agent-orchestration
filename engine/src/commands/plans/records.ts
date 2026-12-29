import { basename } from "node:path";

import { pyStrip } from "../../commands-plans/types.ts";
import { pyPrintable, utf8 } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  forgeRefNumber,
  isBareRefNumber,
  labels,
  pauseRepoOf,
  refKey,
  stripUrlCredentials,
} from "../../plan-catalog/pauses.ts";
import { readRegularFile, lstatSync } from "../../regular-file.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { rstrip, type Plan } from "./plan-file.ts";
import { unescape, type Layout, type Row } from "./table.ts";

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
const TABLE_THREAD = pythonRegex(String.raw`^[\t-\r\x1c-\x20]*\|.*thread`, "i");
const THREAD = pythonRegex(String.raw`^threads?\Z`);
const LOCAL_REF = pythonRegex(String.raw`^(?:#[0-9]+|-)?\Z`);

/**
 * `orch_pause._records`: the one `<!-- orch:paused {...} -->` line inside Current state. A broken
 * record makes the oracle raise, so it defers here; a legal one is read into an ordered map.
 */
export function readRecords(plan: Plan): { index: number | undefined; records: Records } {
  const [start, end] = plan.span ?? deferNow("no Current state");
  const found: Array<[number, string]> = [];
  for (let at = start + 1; at < end; at++) {
    const line = rstrip(plan.plain[at] ?? "");
    if (line.startsWith(MARKER)) found.push([at, line]);
  }
  const first = found[0];
  if (first === undefined) return { index: undefined, records: new Map() };
  if (found.length > 1 || !first[1].endsWith(END)) deferNow("invalid pause record");
  let parsed: unknown;
  try {
    parsed = JSON.parse(first[1].slice(MARKER.length, first[1].length - END.length));
  } catch {
    return deferNow("invalid pause record");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    deferNow("invalid pause record");
  const records: Records = new Map();
  for (const [key, reason] of Object.entries(parsed)) {
    const scoped = key === "plan" || key.startsWith("item ") || key.startsWith("ref ");
    if (!scoped || typeof reason !== "string") deferNow("invalid pause record");
    pyPrintable(key); // a `\\u` escape can name text the plan's bytes did not
    records.set(key, reason);
  }
  return { index: first[0], records };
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

/** Snapshot state and non-owner children still need Python. */
export function requireNoChildren(
  plan: Plan,
  layout: Layout | undefined,
  owner: () => string | undefined,
): void {
  if (!isAbsent(withoutMd(plan.path) + ".threads.json")) deferNow("a pause lists child threads");
  const [start, end] = plan.span ?? [0, 0];
  const beforeItems = plan.plain.slice(start, layout?.start ?? end);
  if (beforeItems.some((line) => TABLE_THREAD.test(line))) deferNow("a pause lists child threads");
  const children = layout?.rows.flatMap(threadsOf(layout)) ?? [];
  if (children.length > 0) {
    const own = owner();
    if (children.some((thread) => thread !== own)) deferNow("a pause lists child threads");
  }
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

/** Python `orch_pause.pause_scope(plan, ref=...)` without thread or repository aliases. */
export function pauseScope(
  file: Plan,
  layout: Layout | undefined,
  records: Records,
  target: string,
): string | undefined {
  return pauseMatcher(file, layout, records)(target);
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
const REQUEST_KEY = pythonRegex(String.raw`^(?:launch|complete)-[0-9a-f]{32}\Z`);
const RETIRED = ["item closed", "no child found"];

export type Request = { key: string; item: string; step: string };

function request(key: string, record: unknown): Request | undefined {
  const map = typeof record === "object" && record !== null && !Array.isArray(record);
  const fields = new Map<string, unknown>(
    map ? Object.entries(record).filter(([, value]) => value !== undefined) : [],
  );
  const [item, step, applied, retired] = ["item", "step", "applied", "retired"].map((name) =>
    fields.get(name),
  );
  const optional = ["thread", "harness", "run", "repo"].filter((name) => fields.has(name));
  const needed = key.startsWith("complete-") ? ["target", "thread"] : [];
  const texts = ["item", "step", "state", ...optional, ...needed].map((name) => fields.get(name));
  if (
    !REQUEST_KEY.test(key) ||
    !texts.every((value) => typeof value === "string") ||
    !pyPrintable(String(item)) ||
    !pyPrintable(String(step)) ||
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
