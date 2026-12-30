import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

import { pyStrip } from "../../commands-plans/types.ts";
import { opaqueArgument, pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { Rules } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import { unescape, type Layout, type Row } from "./table.ts";

export const ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const GENERATED_ID = pythonRegex(String.raw`^i-[0-9a-f]{8}(?:-\d+)?\Z`, "i");
export const PLAN_LINE_MAX = 350;
const SLASHES = pythonRegex("/+$");
const HEADING = pythonRegex(String.raw`^(#{1,6})\s+(.*?)\s*#*\s*\Z`);
const FIELD = pythonRegex(
  String.raw`^\s*(?:[-*]\s+)?(?:\*\*)?([a-z][a-z /_-]*?)(?:\*\*)?\s*:\s*(?:\*\*)?(.*)\Z`,
  "i",
);
const LIST_ITEM = pythonRegex(String.raw`^\s*[-*]\s+(.+)\Z`);
const SPACE_OR_SEP = pythonRegex(String.raw`[\s,|]`);
const EXTRA_COLS: ReadonlyArray<readonly [string, RegExp]> = [
  ["threads", pythonRegex(String.raw`\b(?:^threads?$)\b`)],
  ["thread_harnesses", pythonRegex(String.raw`\b(?:^thread harnesses$)\b`)],
  ["decisions", pythonRegex(String.raw`\b(?:^decisions$)\b`)],
  ["asked_at", pythonRegex(String.raw`\b(?:^asked at$)\b`)],
  ["rejected_decisions", pythonRegex(String.raw`\b(?:^rejected decisions$)\b`)],
];
const NOW = pythonRegex(
  String.raw`^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?(?:Z|([+-])(\d\d):(\d\d))\Z`,
);

/** `item`'s argument rule: text in any admitted script, read and written as UTF-8. */
export const argumentRules = (env: PlansEnv): Rules => ({
  token: (token) => opaqueArgument(token, env.env),
  value: () => true,
});
export { pyStrip };
export { pyPrintable } from "../../host/text.ts";

type Opt = string | undefined;
export type DecisionEntry = { at: string; text: string; source: string | null; question: Opt };
export const shown = (name: string, n = 80): string =>
  name.length <= n ? name : `${name.slice(0, n - 1)}\u2026`;
const shownPoints = (name: string, n: number): string => {
  const chars = Array.from(name);
  return chars.length <= n ? name : `${chars.slice(0, n - 1).join("")}\u2026`;
};
const threadText = (v: string): boolean => v.length > 0 && pyPrintable(v) && !SPACE_OR_SEP.test(v);
export const isThreadId = (v: string): boolean => v.length <= 200 && threadText(v);
export const isThreadIdWithin = (v: string, max: number): boolean =>
  Array.from(v).length <= max && threadText(v);
export const afterIds = (v: string): string[] =>
  v === "" ? [] : v.split(",").map((p) => pyStrip(p));
const num = (s: string | undefined): number => Number(s ?? 0);
const validParts = (d: Date, mo: number, day: number, h: number, mi: number, s: number): boolean =>
  d.getUTCMonth() + 1 === mo &&
  d.getUTCDate() === day &&
  d.getUTCHours() === h &&
  d.getUTCMinutes() === mi &&
  d.getUTCSeconds() === s;

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** `datetime.now(timezone.utc).astimezone().isoformat(timespec="microseconds")` at `at`. */
function localIso(at: Date): string {
  const offset = -at.getTimezoneOffset();
  const wall = new Date(at.getTime() + offset * 60_000).toISOString().slice(0, 23);
  const zone = `${pad2(Math.floor(Math.abs(offset) / 60))}:${pad2(Math.abs(offset) % 60)}`;
  return `${wall}000${offset < 0 ? "-" : "+"}${zone}`;
}

/** The instant of an `item` call: UTC `stamp` and `micro`, and `local` in the caller's offset. */
export type Now = { stamp: string; micro: string; local: string };

/**
 * Parses `--now` (UTC year `1000..9999`), or enforces exact `TZ` parity when omitted. `local` is
 * the time in its own offset, as `now.isoformat(timespec="microseconds")` writes it.
 */
export function parseNow(text: string | true | undefined, env: PlansEnv): Now {
  if (text === undefined) {
    if (env.env.TZ !== process.env.TZ) deferNow("caller TZ differs from process TZ");
    const at = new Date();
    const iso = at.toISOString();
    const micro = `${iso.slice(0, 23)}000+00:00`;
    return { stamp: `${iso.slice(0, 19)}+00:00`, micro, local: localIso(at) };
  }
  const f = typeof text === "string" ? NOW.exec(text) : null;
  if (f === null) return deferNow("--now needs the oracle");
  const [y, mo, d] = [num(f[1]), num(f[2]), num(f[3])];
  const [h, mi, s] = [num(f[4]), num(f[5]), num(f[6])];
  const [oh, om] = [num(f[9]), num(f[10])];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (y < 1000 || y > 9999 || oh > 23 || om > 59 || !validParts(date, mo, d, h, mi, s))
    return deferNow("--now is not a valid time");
  const utc = new Date(date.getTime() - (f[8] === "-" ? -1 : 1) * (oh * 60 + om) * 60_000);
  if (utc.getUTCFullYear() < 1000 || utc.getUTCFullYear() > 9999)
    return deferNow("--now UTC year out of range");
  const base = utc.toISOString().slice(0, 19);
  const fraction = (f[7] ?? "").padEnd(6, "0");
  const zone = f[8] === undefined || oh + om === 0 ? "+00:00" : `${f[8]}${f[9]}:${f[10]}`;
  const local = `${f[1]}-${f[2]}-${f[3]}T${f[4]}:${f[5]}:${f[6]}.${fraction}${zone}`;
  return { stamp: `${base}+00:00`, micro: `${base}.${fraction}+00:00`, local };
}

function ownerLines(lines: readonly string[]): string[] {
  const values: string[] = [];
  let indent = -1;
  for (const line of lines) {
    const h = HEADING.exec(line);
    if (h !== null) {
      if ((h[2] ?? "").toLowerCase() === "owner thread") deferNow("multiline Owner thread");
      indent = -1;
      continue;
    }
    const depth = line.length - pyStrip(line, false).length;
    const f = FIELD.exec(line);
    if (f !== null && (f[1] ?? "").toLowerCase() === "owner thread") {
      indent = depth;
      const body = pyStrip(f[2] ?? "");
      values.push(body !== "" ? body : deferNow("multiline Owner thread"));
    } else if (indent >= 0 && depth > indent && LIST_ITEM.test(line))
      deferNow("nested Owner thread bullet");
    else if (pyStrip(line) !== "" && depth <= indent) indent = -1;
  }
  return values;
}

/** `orch_plans._owning_thread(plan, {}, 200)` for single-line `Owner thread:` fields; defers multi-line/list forms. */
export function findPlanOwner(plan: Plan, max?: number): string | undefined {
  if (plan.span === undefined) return undefined;
  const values = ownerLines(plan.plain.slice(0, plan.span[1]));
  let cleaned = values.length === 1 ? (values[0] ?? "") : "";
  while (cleaned.startsWith("`")) cleaned = cleaned.slice(1);
  while (cleaned.endsWith("`")) cleaned = cleaned.slice(0, -1);
  const valid = max === undefined ? isThreadId(cleaned) : isThreadIdWithin(cleaned, max);
  return cleaned !== "<owning-thread-id>" && valid ? cleaned : undefined;
}

/** `_item_id`: `i-` and eight hex digits of the title's SHA-256, with `-2`, `-3` ... when taken. */
function newId(layout: Layout, title: string): string {
  const base = `i-${createHash("sha256").update(title).digest("hex").slice(0, 8)}`;
  const used = new Set(layout.rows.map((r) => r.id));
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** The row `--new` adds: `_apply_item`'s default state and owner, cells filled in by `render`. */
const fresh = (
  layout: Layout,
  title: string,
  pending: string,
): { row: Row; title: string; created: true } => {
  const row: Row = {
    id: newId(layout, title),
    state: pending,
    owner: "no",
    note: "",
    cells: [],
    line: -1,
    wide: true,
  };
  return { row, title, created: true };
};

/** `core._safe_path`: `~`-relative under the home folder, else the last segment. */
export function safePath(path: string, home: string): string {
  const base = home.replace(SLASHES, "");
  const full = isAbsolute(path) ? resolve(path) : path;
  if (full === base || full.startsWith(`${base}/`)) return `~${full.slice(base.length)}`;
  const name = full.replace(SLASHES, "").split("/").pop() ?? "";
  return name === "" ? "?" : name;
}

/**
 * `_item_target`'s refusal of a row `path` does not hold. A title is a row Python adds, unless
 * `title` refuses it (the `--json` read). `_shown` counts code points (`shownPoints`).
 */
export function missingItem(sel: string, path: string, home: string, title?: string): string {
  const hint = GENERATED_ID.test(sel)
    ? "use the correct ID or an explicit title for a new item"
    : ITEM_ID.test(sel)
      ? "pass --new to orch.py item to create it"
      : undefined;
  if (hint === undefined) return title ?? deferNow("missing item needs Python");
  if (home === "") deferNow("missing item needs Python");
  const where = safePath(path, home);
  return `action: no item ${shownPoints(sel, 60)} in ${shownPoints(where, 100)}; ${hint}`;
}

/**
 * `_item_target`: the one row whose ID, else whose title, is `sel`, "ambiguous", or "missing". A
 * missing row is a new one in state `pending` when that is given.
 */
export function findMatch(
  layout: Layout,
  sel: string,
  pending: string | undefined,
): { row: Row; title: string; created: boolean } | "ambiguous" | "missing" {
  const counts = new Map<string, number>();
  for (const r of layout.rows) counts.set(r.id, (counts.get(r.id) ?? 0) + 1);
  const infos = layout.rows.map((row) => {
    const [l, w] = [cellOf(row, layout.columns, "item"), cellOf(row, layout.columns, "what")];
    return {
      row,
      created: false,
      title: w || l || row.id,
      item: [l || row.id, w].filter(Boolean).join(" "),
      legacy: w ? l : "",
    };
  });
  let hit = infos.filter((i) => i.row.id === sel);
  if (hit.length === 0 && !GENERATED_ID.test(sel))
    hit = infos.filter((i) => sel === i.title || sel === i.item || sel === i.legacy);
  const found = hit[0];
  if (hit.length > 1 || (found !== undefined && (counts.get(found.row.id) ?? 0) !== 1))
    return "ambiguous" as const;
  // A new object of the declared shape: the native build copies on any conversion to another.
  if (found !== undefined) return { row: found.row, title: found.title, created: false };
  if (pending !== undefined && !GENERATED_ID.test(sel)) return fresh(layout, sel, pending);
  return "missing";
}

/** An Items row as the dependency checks see it. */
export type Edge = { id: string; after: string[] };

function byId<E extends Edge>(rows: readonly E[]): Map<string, E[]> {
  const ids = new Map<string, E[]>();
  for (const r of rows) ids.set(r.id, [...(ids.get(r.id) ?? []), r]);
  return ids;
}

/** `_depends_on_self`: whether a walk over single-row prerequisites comes back to `row`. */
export function dependsOnSelf<E extends Edge>(
  row: E,
  rows: readonly E[],
  known?: ReadonlyMap<string, readonly E[]>,
): boolean {
  if (row.after.length === 0) return false;
  const ids = known ?? byId(rows);
  const [pending, seen] = [[...row.after], new Set<string>()];
  for (let ref = pending.pop(); ref !== undefined; ref = pending.pop()) {
    if (ref === row.id) return true;
    const only = ids.get(ref);
    if (!seen.has(ref) && only?.length === 1) pending.push(...(only[0]?.after ?? []));
    seen.add(ref);
  }
  return false;
}

export function extraColumns(layout: Layout): Map<string, number> {
  const [used, extra] = [new Set(layout.columns.values()), new Map<string, number>()];
  for (const [key, re] of EXTRA_COLS) {
    const at = layout.head.findIndex((c, k) => !used.has(k) && re.test(c.toLowerCase()));
    if (at >= 0) {
      extra.set(key, at);
      used.add(at);
    }
  }
  return extra;
}

export const cellOf = (row: Row, cols: ReadonlyMap<string, number>, key: string): string =>
  cols.has(key) ? unescape(row.cells[cols.get(key) ?? -1] ?? "") : "";

const isOptStr = (v: unknown, allowNull: boolean): v is string | null | undefined =>
  (allowNull && v === null) || v === undefined || (typeof v === "string" && pyPrintable(v));

function toDecision(item: unknown): DecisionEntry {
  if (typeof item !== "object" || item === null || Array.isArray(item))
    deferNow("invalid Decisions cell");
  const f = new Map<string, unknown>(Object.entries(item));
  const key = JSON.stringify([...f.keys()]);
  if (key !== '["at","text","source"]' && key !== '["at","text","source","question"]')
    deferNow("extended or reordered Decisions entry");
  const [at, tx, sr, q] = [f.get("at"), f.get("text"), f.get("source"), f.get("question")];
  if (typeof at !== "string" || typeof tx !== "string" || !pyPrintable(at) || !pyPrintable(tx))
    deferNow("invalid Decisions entry");
  if (sr === undefined || !isOptStr(sr, true) || !isOptStr(q, false) || q === null)
    deferNow("invalid Decisions entry");
  return { at, text: tx, source: sr, question: q };
}

export function parseDecisions(raw: string): DecisionEntry[] {
  if (raw === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return deferNow("invalid Decisions cell");
  }
  return Array.isArray(parsed) ? parsed.map(toDecision) : deferNow("invalid Decisions cell");
}

/** The schema-1 page `--json` wraps every answer in: the advice is both its summary and its next step. */
export const jsonPage = (ok: boolean, advice: string, data: string): string =>
  `{"schema":1,"ok":${ok},"decision":${JSON.stringify({ kind: "action", code: ok ? 0 : 1, summary: advice, next: advice })},"warnings":[],"data":${data},"truncated":false,"next_cursor":null}`;

/** The refusal `item --json` prints for an `action:` line, or the result as it is. */
export function jsonRefusal(result: CommandResult): CommandResult {
  if (result.status !== "handled" || result.exitCode !== 1) return result;
  const lines = result.stdout.split("\n");
  const [line, rest] = [lines[0] ?? "", lines.slice(1).join("")];
  if (!line.startsWith("action: ") || rest !== "") return result;
  return handled(1, [jsonPage(false, line.slice("action: ".length), "{}")], result.stderr);
}

/** What an `item` page may add after the row's own fields. */
export interface ItemExtra {
  readonly tags?: ReadonlyMap<string, string>;
  readonly advisory?: string | undefined;
}

/**
 * The data of an `item <plan> <id> --json` page: one row, with its threads' harness tags, its
 * owner decisions and the retro advisory when it has any. The tags keep the threads' order,
 * which an object loses for an ID of digits.
 */
export function itemData(
  id: string,
  title: string,
  state: string,
  threads: readonly string[],
  found: readonly DecisionEntry[],
  { tags = new Map(), advisory }: ItemExtra = {},
): string {
  const pairs = [...tags].map(
    ([thread, tag]) => `${JSON.stringify(thread)}:${JSON.stringify(tag)}`,
  );
  const decisions = found.map((e) => ({
    at: e.at,
    text: e.text,
    source: e.source,
    question: e.question,
  }));
  return [
    JSON.stringify({ id, title, state, threads }).slice(0, -1),
    pairs.length > 0 ? `,"thread_harnesses":{${pairs.join(",")}}` : "",
    found.length > 0 ? `,"decisions":${JSON.stringify(decisions)}` : "",
    advisory === undefined ? "" : `,"advisory":${JSON.stringify(advisory)}`,
    "}",
  ].join("");
}

export const dumpDecisions = (entries: readonly DecisionEntry[]): string =>
  `[${entries.map((e) => `{"at": ${JSON.stringify(e.at)}, "text": ${JSON.stringify(e.text)}, "source": ${e.source === null ? "null" : JSON.stringify(e.source)}${e.question === undefined ? "" : `, "question": ${JSON.stringify(e.question)}`}}`).join(", ")}]`;

export { itemHost, show, syncHost, type SyncHost } from "./read-host.ts";
export { blockedAdvisor } from "./item-blocked.ts";
export { openRequests } from "./records.ts";
export { retroAdvisor } from "./item-retro.ts";
export { requireNoRoute } from "./routes.ts";
export type { Host } from "./host.ts";
