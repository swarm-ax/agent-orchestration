// Read-only selection receipt & binding audit (`orch_selection_receipts.audit`) and ISO row stamp
// parsing (`orch_ledger_fields._ts`). Runs in one streaming pass so memory tracks open receipts, not
// the whole ledger.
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
const isPlainObject = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isFiniteNum = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validClock(parts: readonly number[], zone: string): number | undefined {
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = parts;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  const validDate =
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day;
  const offset = zone === "Z" ? 0 : Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6));
  const ok =
    validDate &&
    year >= 1000 &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offset < 1440 &&
    zone.slice(4, 6) <= "59";
  if (!ok) return undefined;
  return zone.startsWith("-") ? -offset : offset;
}

/** `orch_ledger_fields._ts` with `require_offset=False`: naive stamps are UTC; invalid is `undefined`. */
export function rowStamp(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const match = ISO_ROW.exec(value);
  if (match === null) return undefined;
  const parts = match.slice(1, 7).map(Number);
  const frac = match[7] ?? "";
  const ms = frac === "" ? 0 : Number(frac.slice(0, 3).padEnd(3, "0"));
  const signed = validClock(parts, match[8] ?? "Z");
  if (signed === undefined) return undefined;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = parts;
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms) - signed * 60_000);
}

/** `preferences.selection.receipt_ttl_hours`, defaulting to 24 as in `orch_selection_receipts._ttl`. */
export function receiptTtlHours(assets: YamlMap): number {
  const value = preference(assets, "selection.receipt_ttl_hours");
  if (value === undefined) return 24;
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_CAP
    ? value
    : deferNow("receipt TTL needs Python");
}

function decodedRun(value: string): string {
  let out = value;
  for (let i = 0; i < 4 && out.includes("%"); i++)
    out = out.replaceAll(RUN_ESCAPE, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return out;
}

function validRunId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    RUN_PLAIN.test(decodedRun(value))
  );
}

/** `orch_core._parse_pme(value, allow_slash=True)`. */
function validRung(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = pyStrip(value);
  if (trimmed === "" || trimmed.includes(";") || hasControl(trimmed)) return false;
  const at = trimmed.lastIndexOf("@");
  if (at < 0) return false;
  const pair = pyStrip(trimmed.slice(0, at));
  const effort = pyStrip(trimmed.slice(at + 1)).toLowerCase();
  const sep = pair.includes(":") ? ":" : pair.includes("/") ? "/" : "";
  if (sep === "") return false;
  const idx = pair.indexOf(sep);
  const prov = pyStrip(pair.slice(0, idx));
  const mid = pyStrip(pair.slice(idx + 1));
  return prov !== "" && mid !== "" && !WHITE.test(prov) && EFFORTS.has(effort);
}

function validRubric(row: Row): boolean {
  if (!Object.hasOwn(row, "rubric")) return false;
  const rubric = row.rubric;
  if (rubric === null) return true;
  if (!isPlainObject(rubric)) return false;
  return (
    Object.keys(rubric).length === RUBRIC_KEYS.length &&
    RUBRIC_KEYS.every((key) => {
      const score = rubric[key];
      return typeof score === "number" && Number.isInteger(score) && score >= 0 && score <= 2;
    })
  );
}

function validScores(row: Row, candidates: string[]): boolean {
  const scores = row.score_breakdown;
  if (!isPlainObject(scores)) return false;
  if (
    Object.keys(scores).length !== candidates.length ||
    !candidates.every((cand) => Object.hasOwn(scores, cand))
  )
    return false;
  return candidates.every((cand) => {
    const detail = scores[cand];
    if (!isPlainObject(detail) || !Object.hasOwn(detail, "capability")) return false;
    const cap = detail.capability;
    const capOk = isFiniteNum(cap) || (row.escalation === true && cap === null);
    const costOk =
      !Object.hasOwn(detail, "measured_cost") ||
      (Array.isArray(detail.measured_cost) && detail.measured_cost.every(isFiniteNum));
    return capOk && costOk;
  });
}

function validTierAndRisk(row: Row, orchestrator: boolean): boolean {
  const complexityOk =
    Object.hasOwn(row, "complexity") &&
    ((typeof row.complexity === "string" && TIERS.has(row.complexity)) ||
      (orchestrator && row.complexity === null));
  const riskOk =
    Object.hasOwn(row, "risk") &&
    ((typeof row.risk === "string" && RISKS.has(row.risk)) || (orchestrator && row.risk === null));
  return complexityOk && riskOk;
}

function validCandidates(row: Row): string[] | undefined {
  const candidates = row.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return undefined;
  if (!candidates.every((item): item is string => validRung(item))) return undefined;
  if (candidates[0] !== row.rung || new Set(candidates).size !== candidates.length)
    return undefined;
  return candidates;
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
  const receiptStamp = rowStamp(receipt.ts);
  if (stamp === undefined || receiptStamp === undefined || stamp.getTime() < receiptStamp.getTime())
    return false;
  return (
    validRunId(row.worker_run) &&
    (!Object.hasOwn(row, "verified") || typeof row.verified === "boolean") &&
    BIND_KEYS.every((key) => row[key] === receipt[key]) &&
    (receipt.ref === null || row.ref === receipt.ref) &&
    (!Object.hasOwn(row, "worker") || validRunId(row.worker)) &&
    (!Object.hasOwn(row, "executed_model") ||
      (typeof row.executed_model === "string" && !hasControl(row.executed_model)))
  );
}

const isStale = (receipt: Row, now: Date, ttlHours: number): boolean => {
  const stamp = rowStamp(receipt.ts);
  if (stamp === undefined || now.getTime() < stamp.getTime()) return true;
  return (now.getTime() - stamp.getTime()) / 1000 >= ttlHours * 3600;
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
    for (const [runId, { pos, row }] of receipts)
      if (!bindings.has(runId) && isStale(row, now, ttlHours))
        push(pos, "orphan selection receipt");
    return findings.sort((a, b) => a[0] - b[0]).map(([pos, reason]) => `row ${pos + 1}: ${reason}`);
  };
  return { add, done };
}
