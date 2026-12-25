// Read-only selection receipt & binding audit (`orch_selection_receipts.audit`) and microsecond
// ISO row stamp parsing (`orch_ledger_fields._ts`). Non-exact shapes defer silently.
import { preference, type YamlMap } from "../../core/entry.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import type { Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

const MAX_CAP = 2 ** 31 - 1;
const RUN_PLAIN = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
const RUN_ESCAPE = pythonRegex(String.raw`%([0-9a-fA-F]{2})`, "g");
const WHITE = pythonRegex(String.raw`\s`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`);
const ODD_TTL = pythonRegex(
  String.raw`^[^#\n]*receipt_ttl_hours(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?=[#,}\r\n]|$))`,
  "m",
);
const ISO_STRICT = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?(Z|[+-][0-9]{2}:[0-9]{2})?\Z`,
);
const ROLES = new Set("implementer reviewer orchestrator".split(" "));
const TIERS = new Set("trivial standard hard frontier".split(" "));
const RISKS = new Set("low medium high".split(" "));
const SERVICE_TIERS = new Set("default fast ultrafast".split(" "));
const EFFORTS = new Set("none low medium high xhigh max ultra".split(" "));
const RUBRIC_KEYS = "size uncertainty deps consequences verification coordination".split(" ");
const BIND_KEYS = ["repo", "role", "complexity", "risk", "rung", "service_tier"] as const;
const isObj = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const isFinite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isNum = (v: unknown): boolean =>
  isFinite(v) || (isObj(v) && Object.keys(v).length === 1 && isFinite(v["\u0000float"]));
const eqOrNone = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null);

const asciiPrintable = (text: string): boolean =>
  NON_ASCII.test(text) ? deferNow("non-ASCII printable check needs Python") : PRINTABLE.test(text);

function validClock(parts: readonly number[], zone: string): number | undefined {
  const [y = 0, m = 0, d = 0, h = 0, min = 0, s = 0] = parts;
  const p = new Date(0);
  p.setUTCFullYear(y, m - 1, d);
  const off = zone === "Z" ? 0 : Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  const ok = p.getUTCFullYear() === y && p.getUTCMonth() === m - 1 && p.getUTCDate() === d;
  const inRange =
    y >= 1000 && h <= 23 && min <= 59 && s <= 59 && off < 1440 && zone.slice(4, 6) <= "59";
  return ok && inRange ? (zone.startsWith("-") ? -off : off) : undefined;
}

/** Strict ISO stamp as exact epoch microseconds; any other string shape defers to Python. */
export function rowStampUs(value: unknown): { date: Date; us: bigint } | undefined {
  if (typeof value !== "string") return undefined;
  const match = ISO_STRICT.exec(value);
  const parts = match === null ? [] : match.slice(1, 7).map(Number);
  const signed = match === null ? undefined : validClock(parts, match[8] ?? "Z");
  if (match === null || signed === undefined) return deferNow("row stamp needs Python");
  const usFrac = BigInt((match[7] ?? "").padEnd(6, "0"));
  const [y = 0, m = 0, d = 0, h = 0, min = 0, s = 0] = parts;
  const ms = Date.UTC(y, m - 1, d, h, min, s) - signed * 60_000;
  return { date: new Date(ms + Number(usFrac / 1000n)), us: BigInt(ms) * 1000n + usFrac };
}

/** `preferences.selection.receipt_ttl_hours`, defaulting to 24; float tokens defer. */
export function receiptTtlHours(assets: YamlMap, rawText = ""): number {
  if (ODD_TTL.test(rawText)) deferNow("receipt TTL needs Python");
  const value = preference(assets, "selection.receipt_ttl_hours");
  if (value === undefined) return 24;
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_CAP
    ? value
    : deferNow("receipt TTL needs Python");
}

function validRunId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return false;
  let out = value;
  for (let i = 0; i < 4 && out.includes("%"); i++)
    out = out.replaceAll(RUN_ESCAPE, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return RUN_PLAIN.test(out);
}

/** `orch_core._parse_pme(value, allow_slash=True)`. */
function validRung(value: unknown): boolean {
  if (typeof value !== "string" || !asciiPrintable(value)) return false;
  const trimmed = pyStrip(value);
  const at = trimmed.lastIndexOf("@");
  if (trimmed === "" || trimmed.includes(";") || at < 0) return false;
  const pair = pyStrip(trimmed.slice(0, at));
  const effort = pyStrip(trimmed.slice(at + 1)).toLowerCase();
  const idx = pair.includes(":") ? pair.indexOf(":") : pair.indexOf("/");
  if (idx < 0) return false;
  const prov = pyStrip(pair.slice(0, idx));
  return (
    prov !== "" && pyStrip(pair.slice(idx + 1)) !== "" && !WHITE.test(prov) && EFFORTS.has(effort)
  );
}

function validRubric(row: Row): boolean {
  const r = row.rubric;
  if (!Object.hasOwn(row, "rubric")) return false;
  if (r === null) return true;
  if (!isObj(r) || Object.keys(r).length !== RUBRIC_KEYS.length) return false;
  return RUBRIC_KEYS.every(
    (k) => typeof r[k] === "number" && Number.isInteger(r[k]) && r[k] >= 0 && r[k] <= 2,
  );
}

function validScores(row: Row, candidates: readonly string[]): boolean {
  const scores = row.score_breakdown;
  if (!isObj(scores) || Object.keys(scores).length !== candidates.length) return false;
  return candidates.every((c) => {
    const d = Object.hasOwn(scores, c) ? scores[c] : undefined;
    if (!isObj(d) || !Object.hasOwn(d, "capability")) return false;
    const capOk = isNum(d.capability) || (row.escalation === true && d.capability === null);
    return (
      capOk &&
      (!Object.hasOwn(d, "measured_cost") ||
        (Array.isArray(d.measured_cost) && d.measured_cost.every(isNum)))
    );
  });
}

function validCandidates(row: Row): string[] | undefined {
  if (!validRung(row.rung) || !Array.isArray(row.candidates) || row.candidates.length === 0)
    return undefined;
  const list: string[] = [];
  for (const item of row.candidates) {
    if (typeof item !== "string" || !validRung(item)) return undefined;
    list.push(item);
  }
  return list[0] === row.rung && new Set(list).size === list.length ? list : undefined;
}

const inSetOrOrchNull = (row: Row, key: string, set: ReadonlySet<string>, orch: boolean): boolean =>
  Object.hasOwn(row, key) &&
  ((typeof row[key] === "string" && set.has(row[key])) || (orch && row[key] === null));

function validReceipt(row: Row): boolean {
  const role = row.role;
  const candidates = validCandidates(row);
  if (candidates === undefined || typeof role !== "string" || !ROLES.has(role)) return false;
  const orch = role === "orchestrator";
  return (
    validRunId(row.run_id) &&
    rowStampUs(row.ts) !== undefined &&
    typeof row.repo === "string" &&
    Object.hasOwn(row, "ref") &&
    (row.ref === null || typeof row.ref === "string") &&
    inSetOrOrchNull(row, "complexity", TIERS, orch) &&
    inSetOrOrchNull(row, "risk", RISKS, orch) &&
    typeof row.provisional === "boolean" &&
    typeof row.service_tier === "string" &&
    SERVICE_TIERS.has(row.service_tier) &&
    validRubric(row) &&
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
    BIND_KEYS.every((k) => eqOrNone(row[k], receipt[k])) &&
    (receipt.ref === null || row.ref === receipt.ref) &&
    (!Object.hasOwn(row, "worker") || validRunId(row.worker)) &&
    (!Object.hasOwn(row, "executed_model") ||
      (typeof row.executed_model === "string" && asciiPrintable(row.executed_model)))
  );
}

const isStale = (receipt: Row, nowUs: bigint, ttlHours: number): boolean => {
  const stamp = rowStampUs(receipt.ts);
  return (
    stamp === undefined || nowUs < stamp.us || nowUs - stamp.us >= BigInt(ttlHours) * 3_600_000_000n
  );
};

/** Single-pass streaming audit matching `orch_selection_receipts.audit` without `--repo`. */
export function createReceiptScan(
  now: Date,
  ttlHours: number,
  keep: (chars: number) => void,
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
    const { event, run_id: runId } = row;
    if (event === "select-receipt") {
      if (!validReceipt(row)) return push(pos, "invalid selection receipt");
      if (receipts.has(runId as string)) return push(pos, "duplicate selection receipt");
      keep(JSON.stringify(row).length);
      receipts.set(runId as string, { pos, row });
    } else if (event === "select" && Object.hasOwn(row, "worker_run")) {
      const prior = validRunId(runId) ? receipts.get(runId) : undefined;
      if (prior === undefined || !validBinding(row, prior.row))
        return push(pos, "invalid selection binding or receipt ordering");
      if (bindings.has(runId as string)) return push(pos, "duplicate selection binding");
      keep((runId as string).length);
      bindings.add(runId as string);
    }
  };
  const done = (): string[] => {
    for (const [id, { pos, row }] of receipts)
      if (!bindings.has(id) && isStale(row, nowUs, ttlHours)) push(pos, "orphan selection receipt");
    return findings.sort((a, b) => a[0] - b[0]).map(([pos, reason]) => `row ${pos + 1}: ${reason}`);
  };
  return { add, done };
}
