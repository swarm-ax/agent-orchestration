// Read-only receipt/binding audit & µs ISO stamp parsing; non-exact shapes defer silently.
import { preference, type YamlMap } from "../../core/entry.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import type { Row } from "../../host/ledger.ts";
import { pythonRegex as re } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

const S = (s: string) => new Set(s.split(" "));
const ROLES = S("implementer reviewer orchestrator");
const TIERS = S("trivial standard hard frontier");
const RISKS = S("low medium high");
const SERVICE_TIERS = S("default fast ultrafast");
const EFFORTS = S("none low medium high xhigh max ultra");
const RUBRIC_KEYS = "size uncertainty deps consequences verification coordination".split(" ");
const BIND_KEYS = ["repo", "role", "complexity", "risk", "rung", "service_tier"] as const;
const RUN_PLAIN = re(String.raw`^[A-Za-z0-9._:/-]+\Z`);
const RUN_ESCAPE = re(String.raw`%([0-9a-fA-F]{2})`, "g");
const WHITE = re(String.raw`\s`);
const PRINTABLE = re(String.raw`^[\x20-\x7e]*\Z`);
const NON_ASCII = re(String.raw`[^\x00-\x7f]`);
const ODD_TTL = re(
  String.raw`^[^#\n]*receipt_ttl_hours(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?=[#,}\r\n]|$))`,
  "m",
);
const ISO_STRICT = re(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?(Z|[+-][0-9]{2}:[0-9]{2})?\Z`,
);
const isObj = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const isNum = (v: unknown): boolean =>
  num(v) || (isObj(v) && Object.keys(v).length === 1 && num(v["\u0000float"]));
const asciiPrintable = (t: string): boolean =>
  NON_ASCII.test(t) ? deferNow("non-ASCII printable") : PRINTABLE.test(t);
const inSet = (row: Row, k: string, set: ReadonlySet<string>, orch: boolean): boolean =>
  Object.hasOwn(row, k) && ((isStr(row[k]) && set.has(row[k])) || (orch && row[k] === null));

const validClock = (parts: readonly number[], z: string): number | undefined => {
  const [y = 0, m = 0, d = 0, h = 0, min = 0, s = 0] = parts;
  const p = new Date(0);
  p.setUTCFullYear(y, m - 1, d);
  const off = z === "Z" ? 0 : Number(z.slice(1, 3)) * 60 + Number(z.slice(4, 6));
  const dOk = p.getUTCFullYear() === y && p.getUTCMonth() === m - 1 && p.getUTCDate() === d;
  const cOk = y >= 1000 && h <= 23 && min <= 59 && s <= 59 && off < 1440 && z.slice(4, 6) <= "59";
  return dOk && cOk ? (z.startsWith("-") ? -off : off) : undefined;
};

export function rowStampUs(value: unknown): { date: Date; us: bigint } | undefined {
  if (!isStr(value)) return undefined;
  const match = ISO_STRICT.exec(value);
  const parts = match === null ? [] : match.slice(1, 7).map(Number);
  const signed = match === null ? undefined : validClock(parts, match[8] ?? "Z");
  if (match === null || signed === undefined) return deferNow("row stamp needs Python");
  const usFrac = BigInt((match[7] ?? "").padEnd(6, "0"));
  const [y = 0, m = 0, d = 0, h = 0, min = 0, s = 0] = parts;
  const ms = Date.UTC(y, m - 1, d, h, min, s) - signed * 60_000;
  return { date: new Date(ms + Number(usFrac / 1000n)), us: BigInt(ms) * 1000n + usFrac };
}

export function receiptTtlHours(assets: YamlMap, rawText = ""): number {
  if (ODD_TTL.test(rawText)) deferNow("receipt TTL needs Python");
  const v = preference(assets, "selection.receipt_ttl_hours") ?? 24;
  return typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 2 ** 31 - 1
    ? v
    : deferNow("receipt TTL needs Python");
}

function validRunId(v: unknown): v is string {
  if (!isStr(v) || v.length === 0 || v.length > 200) return false;
  let out = v;
  for (let i = 0; i < 4 && out.includes("%"); i++)
    out = out.replaceAll(RUN_ESCAPE, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  return RUN_PLAIN.test(out);
}

function validRung(v: unknown): boolean {
  if (!isStr(v) || !asciiPrintable(v)) return false;
  const t = pyStrip(v);
  const at = t.lastIndexOf("@");
  const pair = t === "" || t.includes(";") || at < 0 ? "" : pyStrip(t.slice(0, at));
  const i = pair.includes(":") ? pair.indexOf(":") : pair.indexOf("/");
  const p = i < 0 ? "" : pyStrip(pair.slice(0, i));
  const e = pyStrip(t.slice(at + 1)).toLowerCase();
  return p !== "" && pyStrip(pair.slice(i + 1)) !== "" && !WHITE.test(p) && EFFORTS.has(e);
}

const validRubric = ({ rubric: r }: Row, has: boolean): boolean => {
  const s = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 2;
  return (
    has &&
    (r === null || (isObj(r) && Object.keys(r).length === 6 && RUBRIC_KEYS.every((k) => s(r[k]))))
  );
};
function validScores(row: Row, cands: readonly string[]): boolean {
  const s = row.score_breakdown;
  if (!isObj(s) || Object.keys(s).length !== cands.length) return false;
  return cands.every((c) => {
    const d = Object.hasOwn(s, c) ? s[c] : undefined;
    if (!isObj(d) || !Object.hasOwn(d, "capability")) return false;
    const cap = isNum(d.capability) || (row.escalation === true && d.capability === null);
    const cost = d.measured_cost;
    return (
      cap && (!Object.hasOwn(d, "measured_cost") || (Array.isArray(cost) && cost.every(isNum)))
    );
  });
}

function validCandidates(row: Row): string[] | undefined {
  if (!validRung(row.rung) || !Array.isArray(row.candidates) || row.candidates.length === 0)
    return undefined;
  const list = row.candidates.filter((x): x is string => isStr(x) && validRung(x));
  return list.length === row.candidates.length &&
    list[0] === row.rung &&
    new Set(list).size === list.length
    ? list
    : undefined;
}

function validReceipt(row: Row): boolean {
  const candidates = validCandidates(row);
  if (candidates === undefined || !isStr(row.role) || !ROLES.has(row.role)) return false;
  const orch = row.role === "orchestrator";
  return (
    validRunId(row.run_id) &&
    rowStampUs(row.ts) !== undefined &&
    isStr(row.repo) &&
    Object.hasOwn(row, "ref") &&
    (row.ref === null || isStr(row.ref)) &&
    inSet(row, "complexity", TIERS, orch) &&
    inSet(row, "risk", RISKS, orch) &&
    typeof row.provisional === "boolean" &&
    isStr(row.service_tier) &&
    SERVICE_TIERS.has(row.service_tier) &&
    validRubric(row, Object.hasOwn(row, "rubric")) &&
    validScores(row, candidates)
  );
}

function validBinding(row: Row, receipt: Row): boolean {
  const stamp = rowStampUs(row.ts);
  const prior = rowStampUs(receipt.ts);
  if (stamp === undefined || prior === undefined || stamp.us < prior.us) return false;
  return (
    validRunId(row.worker_run) &&
    (!Object.hasOwn(row, "verified") || typeof row.verified === "boolean") &&
    BIND_KEYS.every((k) => (row[k] ?? null) === (receipt[k] ?? null)) &&
    (receipt.ref === null || row.ref === receipt.ref) &&
    (!Object.hasOwn(row, "worker") || validRunId(row.worker)) &&
    (!Object.hasOwn(row, "executed_model") ||
      (isStr(row.executed_model) && asciiPrintable(row.executed_model)))
  );
}

const isStale = (receipt: Row, nowUs: bigint, ttlHours: number): boolean => {
  const stamp = rowStampUs(receipt.ts);
  if (stamp === undefined || nowUs < stamp.us) return true;
  if (ttlHours * 3600 >= 2 ** 33) deferNow("large receipt TTL needs Python");
  return Number(nowUs - stamp.us) / 1_000_000 >= ttlHours * 3600;
};

/** Single-pass streaming audit matching `orch_selection_receipts.audit`. */
export function createReceiptScan(
  now: Date,
  ttlHours: number,
  keep: (chars: number) => void,
  matchRepo?: (row: Row) => boolean,
): { add: (pos: number, row: Row) => void; done: () => string[] } {
  const nowUs = BigInt(now.getTime()) * 1000n;
  const receipts = new Map<string, { pos: number; row: Row }>();
  const bindings = new Set<string>();
  const findings: [number, string][] = [];
  const push = (pos: number, reason: string): void => {
    keep(reason.length);
    findings.push([pos, reason]);
  };
  const add = (pos: number, row: Row): void => {
    if (matchRepo !== undefined && !matchRepo(row)) return;
    const { event, run_id: id } = row;
    if (event === "select-receipt") {
      if (!validReceipt(row)) return push(pos, "invalid selection receipt");
      if (receipts.has(id as string)) return push(pos, "duplicate selection receipt");
      keep(JSON.stringify(row).length);
      receipts.set(id as string, { pos, row });
    } else if (event === "select" && Object.hasOwn(row, "worker_run")) {
      const prior = validRunId(id) ? receipts.get(id) : undefined;
      if (prior === undefined || !validBinding(row, prior.row))
        return push(pos, "invalid selection binding or receipt ordering");
      if (bindings.has(id as string)) return push(pos, "duplicate selection binding");
      keep((id as string).length);
      bindings.add(id as string);
    }
  };
  const done = (): string[] => {
    for (const [id, { pos, row }] of Array.from(receipts))
      if (!bindings.has(id) && isStale(row, nowUs, ttlHours)) push(pos, "orphan selection receipt");
    return findings.sort((a, b) => a[0] - b[0]).map(([pos, reason]) => `row ${pos + 1}: ${reason}`);
  };
  return { add, done };
}
