// Attribution and latest-outcome matching for log's implementer receipts.
import { preference } from "../../core/assets.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { ledgerRole } from "./attempt.ts";
import { rowStampUs } from "./audit-receipts.ts";
import type { LogAssets } from "./log-assets.ts";

export type Scope = { repo: string; ref: string; run: string; outcome: string };
export type Seen = { row: PyObject; line: string };
export type Receipt = {
  select?: Seen;
  complete?: Seen;
  merged?: Map<string, PyJson>;
  overrides: Map<string, unknown>;
  sources: Map<string, string>;
};

export function matchingOutcome(row: PyObject | undefined, scope: Scope): string | undefined {
  const outcome = row?.get("outcome");
  return (outcome === "incomplete" || outcome === "blocked-design") &&
    row?.get("event") === "complete" &&
    row.get("repo") === scope.repo &&
    row.get("ref") === scope.ref &&
    row.get("role") === "implementer" &&
    row.get("run_id") === scope.run
    ? outcome
    : undefined;
}

function inheritCompletion(
  receipt: Receipt,
  merged: Map<string, PyJson>,
  row: PyObject,
  line: string,
): void {
  const inherited = parseJson(line);
  if (typeof inherited !== "object" || inherited === null || Array.isArray(inherited))
    deferNow("handback completion fields need Python");
  for (const [key, value] of Object.entries(inherited)) receipt.overrides.set(key, value);
  for (const key of ["rubric", "quota_multiplier"]) {
    if (row.has(key)) receipt.sources.set(key, line);
  }
  receipt.complete = { row, line };
  row.forEach((value, key) => {
    merged.set(key, value);
  });
}

export function decodeReceipt(line: string): PyObject | undefined {
  try {
    const row = pyJsonLoads(line);
    return isDict(row) ? row : undefined;
  } catch (error) {
    if (!(error instanceof JsonDecodeError)) throw error;
    return deferNow("handback ledger row needs Python");
  }
}

export function collectReceipt(receipt: Receipt, line: string, scope: Scope): void {
  if (line.trim() === "") return;
  const row = decodeReceipt(line);
  if (row?.get("repo") !== scope.repo || row.get("ref") !== scope.ref) return;
  const event = row.get("event");
  if (event === "dispatch-check" && row.get("result") === "ok")
    deferNow("handback dispatch verification needs Python");
  if (ledgerRole(row.get("role")) !== "implementer") return;
  if (event === "dispatch" || event === "dispatch-check")
    deferNow("handback dispatch attribution needs Python");
  if (event !== "select" && event !== "complete") return;

  const worker = row.has("worker_run") ? row.get("worker_run") : row.get("run_id");
  if (worker !== scope.run) deferNow("handback run attribution needs Python");
  if (event === "select") {
    if (receipt.select !== undefined) deferNow("multiple handback selections need Python");
    receipt.select = { row, line };
    const merged = new Map<string, PyJson>();
    row.forEach((value, key) => {
      merged.set(key, value);
    });
    receipt.merged = merged;
    return;
  }
  if (receipt.merged === undefined || matchingOutcome(row, scope) === undefined)
    deferNow("earlier handback completion needs Python");
  inheritCompletion(receipt, receipt.merged, row, line);
}

export function requireRecentReceipt(row: PyObject, assets: LogAssets, now: string): void {
  const before = rowStampUs(row.get("ts"));
  const after = rowStampUs(now);
  if (
    assets.assets.has("harnesses") ||
    preference(assets.assets, "select.early_handback_window_hours") !== undefined ||
    before === undefined ||
    after === undefined ||
    after.us <= before.us ||
    after.us - before.us >= 86_400_000_000n
  )
    deferNow("handback receipt age needs Python");
}

export function receiptEffective(row: PyObject): string {
  const effective = row.get("effective");
  if (pyTruthy(effective) || row.get("event") !== "select")
    return typeof effective === "string"
      ? effective
      : deferNow("handback effective rung needs Python");
  const provider = row.get("provider");
  const model = row.get("model");
  const effort = row.get("effort");
  if (
    typeof provider !== "string" ||
    provider === "" ||
    typeof model !== "string" ||
    model === "" ||
    typeof effort !== "string" ||
    effort === ""
  )
    return deferNow("handback effective rung needs Python");
  return `${provider}:${model}@${effort}`;
}
