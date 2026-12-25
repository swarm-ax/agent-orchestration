// Read-only selection receipt & binding audit (`orch_selection_receipts.audit`) and ISO row stamp
// parsing (`orch_ledger_fields._ts`), streaming so memory tracks open receipts, not the ledger.
import { preference, type YamlMap } from "../../core/entry.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import type { Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

const MAX_CAP = 2 ** 31 - 1;
const RUN_PLAIN = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
const RUN_ESCAPE = pythonRegex(String.raw`%([0-9a-fA-F]{2})`, "g");
const WHITE = pythonRegex(String.raw`\s`);
const ISO_ROW = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?(Z|[+-][0-9]{2}:[0-9]{2})?\Z`,
);
const ROLES = new Set(["implementer", "reviewer", "orchestrator"]);
const TIERS = new Set(["trivial", "standard", "hard", "frontier"]);
const RISKS = new Set(["low", "medium", "high"]);
const SERVICE_TIERS = new Set(["default", "fast", "ultrafast"]);
const EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);
const RUBRIC_KEYS = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];
const BIND_KEYS = ["repo", "role", "complexity", "risk", "rung", "service_tier"] as const;
const isObj = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validClock(parts: readonly number[], zone: string): number | undefined {
  const [y = 0, m = 0, d = 0, h = 0, min = 0, s = 0] = parts;
  const probe = new Date(0);
  probe.setUTCFullYear(y, m - 1, d);
  const offset = zone === "Z" ? 0 : Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  const ok =
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === m - 1 &&
    probe.getUTCDate() === d &&
    y >= 1000 &&
    h <= 23 &&
    min <= 59 &&
    s <= 59 &&
    offset < 1440 &&
    zone.slice(4, 6) <= "59";
  return ok ? (zone.startsWith("-") ? -offset : offset) : undefined;
}

/** `orch_ledger_fields._ts` with `require_offset=False`: naive stamps are UTC; invalid is `undefined`. */
export function rowStamp(value: unknown): Date | undefined {
  const match = typeof value === "string" ? ISO_ROW.exec(value) : null;
  if (match === null) return undefined;
  const parts = match.slice(1, 7).map(Number);
  const signed = validClock(parts, match[8] ?? "Z");
  if (signed === undefined) return undefined;
  const frac = match[7] ?? "";
  const ms = frac === "" ? 0 : Number(frac.slice(0, 3).padEnd(3, "0"));
  const [y = 0, m = 0, d = 0, h = 0, min = 0, s = 0] = parts;
  return new Date(Date.UTC(y, m - 1, d, h, min, s, ms) - signed * 60_000);
}

/** `preferences.selection.receipt_ttl_hours`, defaulting to 24 as in `orch_selection_receipts._ttl`. */
export function receiptTtlHours(assets: YamlMap): number {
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
  if (typeof value !== "string") return false;
  const trimmed = pyStrip(value);
  const at = trimmed.lastIndexOf("@");
  if (trimmed === "" || trimmed.includes(";") || hasControl(trimmed) || at < 0) return false;
  const pair = pyStrip(trimmed.slice(0, at));
  const effort = pyStrip(trimmed.slice(at + 1)).toLowerCase();
  const sep = pair.includes(":") ? ":" : pair.includes("/") ? "/" : "";
  const idx = sep === "" ? -1 : pair.indexOf(sep);
  if (idx < 0) return false;
  const prov = pyStrip(pair.slice(0, idx));
  return (
    prov !== "" && pyStrip(pair.slice(idx + 1)) !== "" && !WHITE.test(prov) && EFFORTS.has(effort)
  );
}

function validRubric(row: Row): boolean {
  const rubric = row.rubric;
  if (!Object.hasOwn(row, "rubric")) return false;
  if (rubric === null) return true;
  if (!isObj(rubric) || Object.keys(rubric).length !== RUBRIC_KEYS.length) return false;
  return RUBRIC_KEYS.every((k) => {
    const v = rubric[k];
    return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 2;
  });
}

function validScores(row: Row, candidates: readonly string[]): boolean {
  const scores = row.score_breakdown;
  if (!isObj(scores) || Object.keys(scores).length !== candidates.length) return false;
  return candidates.every((cand) => {
    const detail = Object.hasOwn(scores, cand) ? scores[cand] : undefined;
    if (!isObj(detail) || !Object.hasOwn(detail, "capability")) return false;
    const cap = detail.capability;
    const cost = detail.measured_cost;
    const capOk = isNum(cap) || (row.escalation === true && cap === null);
    return (
      capOk &&
      (!Object.hasOwn(detail, "measured_cost") || (Array.isArray(cost) && cost.every(isNum)))
    );
  });
}

function validTierAndRisk(row: Row, orchestrator: boolean): boolean {
  const c = row.complexity;
  const r = row.risk;
  const cOk =
    Object.hasOwn(row, "complexity") &&
    ((typeof c === "string" && TIERS.has(c)) || (orchestrator && c === null));
  const rOk =
    Object.hasOwn(row, "risk") &&
    ((typeof r === "string" && RISKS.has(r)) || (orchestrator && r === null));
  return cOk && rOk;
}

function validCandidates(row: Row): string[] | undefined {
  const raw = row.candidates;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const list: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !validRung(item)) return undefined;
    list.push(item);
  }
  return list[0] === row.rung && new Set(list).size === list.length ? list : undefined;
}

function validReceipt(row: Row): boolean {
  const role = row.role;
  const candidates = validCandidates(row);
  if (candidates === undefined || typeof role !== "string" || !ROLES.has(role)) return false;
  return (
    validRunId(row.run_id) &&
    rowStamp(row.ts) !== undefined &&
    typeof row.repo === "string" &&
    Object.hasOwn(row, "ref") &&
    (row.ref === null || typeof row.ref === "string") &&
    validTierAndRisk(row, role === "orchestrator") &&
    typeof row.provisional === "boolean" &&
    typeof row.service_tier === "string" &&
    SERVICE_TIERS.has(row.service_tier) &&
    validRubric(row) &&
    validScores(row, candidates)
  );
}

function validBinding(row: Row, receipt: Row): boolean {
  const stamp = rowStamp(row.ts);
  const prior = rowStamp(receipt.ts);
  if (stamp === undefined || prior === undefined || stamp.getTime() < prior.getTime()) return false;
  return (
    validRunId(row.worker_run) &&
    (!Object.hasOwn(row, "verified") || typeof row.verified === "boolean") &&
    BIND_KEYS.every((k) => row[k] === receipt[k]) &&
    (receipt.ref === null || row.ref === receipt.ref) &&
    (!Object.hasOwn(row, "worker") || validRunId(row.worker)) &&
    (!Object.hasOwn(row, "executed_model") ||
      (typeof row.executed_model === "string" && !hasControl(row.executed_model)))
  );
}

const isStale = (receipt: Row, now: Date, ttlHours: number): boolean => {
  const stamp = rowStamp(receipt.ts);
  return (
    stamp === undefined ||
    now.getTime() < stamp.getTime() ||
    (now.getTime() - stamp.getTime()) / 1000 >= ttlHours * 3600
  );
};

/** Single-pass streaming audit matching `orch_selection_receipts.audit` without `--repo`. */
export function createReceiptScan(
  now: Date,
  ttlHours: number,
  keep: (chars: number) => void,
): { add: (pos: number, row: Row) => void; done: () => string[] } {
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
      if (!validReceipt(row)) push(pos, "invalid selection receipt");
      else if (receipts.has(runId as string)) push(pos, "duplicate selection receipt");
      else {
        keep(JSON.stringify(row).length);
        receipts.set(runId as string, { pos, row });
      }
    } else if (event === "select" && Object.hasOwn(row, "worker_run")) {
      const prior = validRunId(runId) ? receipts.get(runId) : undefined;
      if (prior === undefined || !validBinding(row, prior.row))
        push(pos, "invalid selection binding or receipt ordering");
      else if (bindings.has(runId as string)) push(pos, "duplicate selection binding");
      else {
        keep((runId as string).length);
        bindings.add(runId as string);
      }
    }
  };
  const done = (): string[] => {
    for (const [id, { pos, row }] of receipts)
      if (!bindings.has(id) && isStale(row, now, ttlHours)) push(pos, "orphan selection receipt");
    return findings.sort((a, b) => a[0] - b[0]).map(([pos, reason]) => `row ${pos + 1}: ${reason}`);
  };
  return { add, done };
}
