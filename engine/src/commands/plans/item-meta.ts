import { isPrintable, pyStrip } from "../../commands-plans/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import { unescape, type Layout, type Row } from "./table.ts";

export const ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
export const GENERATED_ID = pythonRegex(String.raw`^i-[0-9a-f]{8}(?:-\d+)?\Z`, "i");
export const PLAN_LINE_MAX = 350;
const HEADING = pythonRegex(String.raw`^(#{1,6})\s+(.*?)\s*#*\s*\Z`);
const FIELD = pythonRegex(
  String.raw`^\s*(?:[-*]\s+)?(?:\*\*)?([a-z][a-z /_-]*?)(?:\*\*)?\s*:\s*(?:\*\*)?(.*)\Z`,
  "i",
);
const SPACE_OR_SEP = pythonRegex(String.raw`[\s,|]`);
const EXTRA_COLS: ReadonlyArray<readonly [string, RegExp]> = [
  ["threads", pythonRegex(String.raw`\b(?:^threads?$)\b`)],
  ["decisions", pythonRegex(String.raw`\b(?:^decisions$)\b`)],
];
const NOW = pythonRegex(
  String.raw`^(?P<y>\d{4})-(?P<mo>\d\d)-(?P<d>\d\d)T(?P<h>\d\d):(?P<mi>\d\d):(?P<s>\d\d)(?:\.(?P<f>\d{1,6}))?(?:Z|(?P<sign>[+-])(?P<oh>\d\d):(?P<om>\d\d))\Z`,
);

export type DecisionEntry = { at: string; text: string; source: string | null; question?: string };
export const shown = (name: string, n = 80): string =>
  name.length <= n ? name : `${name.slice(0, n - 1)}\u2026`;
export const isThreadId = (v: string): boolean =>
  v.length > 0 && v.length <= 200 && isPrintable(v) && !SPACE_OR_SEP.test(v);
export const afterIds = (v: string): string[] =>
  v === "" ? [] : v.split(",").map((p) => pyStrip(p));
const num = (s: string | undefined): number => Number(s ?? 0);
const validParts = (d: Date, mo: number, day: number, h: number, mi: number, s: number): boolean =>
  d.getUTCMonth() + 1 === mo &&
  d.getUTCDate() === day &&
  d.getUTCHours() === h &&
  d.getUTCMinutes() === mi &&
  d.getUTCSeconds() === s;

/** Parses `--now` (UTC year `1000..9999`), or enforces exact `TZ` parity when omitted. */
export function parseNow(
  text: string | true | undefined,
  env: PlansEnv,
): { stamp: string; micro: string } {
  if (text === undefined) {
    if (env.env.TZ !== process.env.TZ) deferNow("caller TZ differs from process TZ");
    const iso = new Date().toISOString();
    return { stamp: `${iso.slice(0, 19)}+00:00`, micro: `${iso.slice(0, 23)}000+00:00` };
  }
  const f = typeof text === "string" ? NOW.exec(text)?.groups : undefined;
  if (f === undefined) return deferNow("--now needs the oracle");
  const [y, mo, d] = [num(f.y), num(f.mo), num(f.d)];
  const [h, mi, s] = [num(f.h), num(f.mi), num(f.s)];
  const [oh, om] = [num(f.oh), num(f.om)];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (y < 1000 || y > 9999 || oh > 23 || om > 59 || !validParts(date, mo, d, h, mi, s))
    return deferNow("--now is not a valid time");
  const utc = new Date(date.getTime() - (f.sign === "-" ? -1 : 1) * (oh * 60 + om) * 60_000);
  if (utc.getUTCFullYear() < 1000 || utc.getUTCFullYear() > 9999)
    return deferNow("--now UTC year out of range");
  const base = utc.toISOString().slice(0, 19);
  return { stamp: `${base}+00:00`, micro: `${base}.${(f.f ?? "").padEnd(6, "0")}+00:00` };
}

/** `orch_plans._owning_thread(plan, {}, 200)` for single-line `Owner thread:` fields; defers multi-line/list forms. */
export function findPlanOwner(plan: Plan): string | undefined {
  if (plan.span === undefined) return undefined;
  const values: string[] = [];
  for (const line of plan.plain.slice(0, plan.span[1])) {
    const h = HEADING.exec(line);
    if (h !== null && (h[2] ?? "").toLowerCase() === "owner thread")
      deferNow("multiline Owner thread heading");
    const f = FIELD.exec(line);
    if (f === null || (f[1] ?? "").toLowerCase() !== "owner thread") continue;
    const body = pyStrip(f[2] ?? "");
    if (body === "") deferNow("multiline Owner thread field");
    values.push(body);
  }
  let cleaned = values.length === 1 ? (values[0] ?? "") : "";
  while (cleaned.startsWith("`")) cleaned = cleaned.slice(1);
  while (cleaned.endsWith("`")) cleaned = cleaned.slice(0, -1);
  return cleaned !== "<owning-thread-id>" && isThreadId(cleaned) ? cleaned : undefined;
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

export const cellOf = (row: Row, cols: ReadonlyMap<string, number>, key: string): string => {
  const idx = cols.get(key);
  return idx === undefined ? "" : unescape(row.cells[idx] ?? "");
};

const isOptStr = (v: unknown, allowNull: boolean): v is string | null | undefined =>
  (allowNull && v === null) || v === undefined || (typeof v === "string" && isPrintable(v));

function toDecision(item: unknown): DecisionEntry {
  if (typeof item !== "object" || item === null || Array.isArray(item))
    deferNow("invalid Decisions cell");
  const fields = new Map<string, unknown>(Object.entries(item));
  const k = [...fields.keys()];
  const ordered =
    k[0] === "at" &&
    k[1] === "text" &&
    k[2] === "source" &&
    (k.length === 3 || (k.length === 4 && k[3] === "question"));
  if (!ordered) deferNow("extended or reordered Decisions entry");
  const [at, text, src, q] = [
    fields.get("at"),
    fields.get("text"),
    fields.get("source"),
    fields.get("question"),
  ];
  if (typeof at !== "string" || typeof text !== "string" || !isPrintable(at) || !isPrintable(text))
    deferNow("invalid Decisions entry");
  if (src === undefined || !isOptStr(src, true) || !isOptStr(q, false) || q === null)
    deferNow("invalid Decisions entry");
  return q === undefined ? { at, text, source: src } : { at, text, source: src, question: q };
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

export const dumpDecisions = (entries: readonly DecisionEntry[]): string =>
  `[${entries.map((e) => `{"at": ${JSON.stringify(e.at)}, "text": ${JSON.stringify(e.text)}, "source": ${e.source === null ? "null" : JSON.stringify(e.source)}${e.question === undefined ? "" : `, "question": ${JSON.stringify(e.question)}`}}`).join(", ")}]`;
