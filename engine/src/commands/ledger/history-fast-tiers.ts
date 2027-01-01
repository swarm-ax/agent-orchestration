// Fast service-tier notes for `history` and `history --usage` (`_history_tier_actions` and
// `_tier_run_actions(..., history=True)` in orch_ledger_reports.py and orch_usage_tiers.py).
// Answers read-only without a write lock or plans scan when every affected thread already has an
// unapproved-fast-tier friction row and no approved_fast grants could match.
import { createHash } from "node:crypto";

import { strip as pyStrip } from "../../core/yaml.ts";
import type { Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

/** `orch_usage.RUN_ID`: only a usage row with such a `tier_thread` is weighed. */
const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
const PROVIDER_ID = pythonRegex(String.raw`^[a-zA-Z0-9][a-zA-Z0-9._-]*\Z`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const STANDARD_TIERS = new Set(["default", "standard", "auto"]);

export type FastTierState = {
  /** Whether any weighed usage row had a `service_tier` property. */
  tiered: boolean;
  /** `tier_thread` values of weighed usage rows whose service tier is not standard. */
  fastThreads: string[];
  /** `thread_key` values already recorded as `unapproved-fast-tier` friction. */
  seenThreads: Set<string>;
};

export function createFastTierState(): FastTierState {
  return { tiered: false, fastThreads: [], seenThreads: new Set() };
}

/** Records a `friction` row whose `failure_class` is `unapproved-fast-tier`. */
export function recordTierFriction(row: Row, state: FastTierState): void {
  if (
    row.event === "friction" &&
    row.failure_class === "unapproved-fast-tier" &&
    typeof row.thread_key === "string"
  ) {
    state.seenThreads.add(row.thread_key);
  }
}

/** Whether a usage row carries a non-standard `service_tier` on a valid `tier_thread`. */
export function isFastTierUsageRow(row: Row): boolean {
  const { service_tier: tier, tier_thread: thread } = row;
  if (typeof tier !== "string" || typeof thread !== "string" || !RUN_ID.test(thread)) return false;
  const name = pyStrip(tier).toLowerCase();
  return name !== "" && !STANDARD_TIERS.has(name);
}

/** Whether `_tier_context` weighs at least one provider pool for this usage row. */
export function hasTierProvider(row: Row): boolean {
  const provider = row.provider;
  if (typeof provider === "string" && PROVIDER_ID.test(provider)) return true;
  return row.source === "codex" || row.source === "claude";
}

/** Records a weighed usage row for fast service-tier checking. */
export function recordTierUsage(row: Row, state: FastTierState): void {
  if (Object.hasOwn(row, "service_tier")) state.tiered = true;
  if (isFastTierUsageRow(row) && hasTierProvider(row)) {
    state.fastThreads.push(row.tier_thread as string);
  }
}

/** `orch_usage.thread_key` for ASCII printable IDs. */
function threadKey(thread: string): string | undefined {
  if (pyStrip(thread) === "" || !PRINTABLE.test(thread)) return undefined;
  return createHash("sha256").update(thread).digest("hex");
}

export type TierCheckContext = {
  checkTiers: () => void;
  flagUnapprovedFast?: boolean | undefined;
  hasApprovedFast?: boolean | undefined;
};

/**
 * Returns the `note: ...` lines Python prints for past unapproved fast runs, or defers when
 * approvals, non-ASCII threads, or unrecorded friction require Python's full path.
 */
export function resolveFastTierNotes(context: TierCheckContext, state: FastTierState): string[] {
  if (!state.tiered) return [];
  context.checkTiers();
  if (context.flagUnapprovedFast === false) return [];
  if (state.fastThreads.length === 0) return [];
  if (context.flagUnapprovedFast === undefined || context.hasApprovedFast !== false) {
    deferNow("a fast service tier needs Python");
  }
  const affected = new Map<string, number>();
  for (const thread of state.fastThreads) {
    const key = threadKey(thread);
    if (key === undefined || !state.seenThreads.has(key)) {
      deferNow("a fast service tier needs Python");
    }
    affected.set(key, (affected.get(key) ?? 0) + 1);
  }
  let runs = 0;
  for (const count of affected.values()) runs += count;
  return [`note: ${runs} past unapproved fast run(s) on ${affected.size} thread(s)`];
}
