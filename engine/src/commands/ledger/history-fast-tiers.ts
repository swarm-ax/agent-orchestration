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
const SIMPLE_PROVIDER_ID = pythonRegex(String.raw`^[a-zA-Z0-9][a-zA-Z0-9._-]*\Z`);
/** `orch_assets.POOL_ID`: Python also accepts `/` in pool IDs. */
const POOL_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const BASE_STANDARD = new Set(["default", "standard", "auto"]);
const FLEX_STANDARD_PROVIDERS = new Set(["codex", "openai"]);

export type FastTierState = {
  /** Whether any weighed usage row had a `service_tier` property. */
  tiered: boolean;
  /** Count of weighed fast usage rows per `thread_key` (`sha256(thread)`). */
  affected: Map<string, number>;
  /** Whether a weighed row needs Python (slash provider ID or non-ASCII thread ID). */
  needsPython: boolean;
  /** `thread_key` values already recorded as `unapproved-fast-tier` friction. */
  seenThreads: Set<string>;
};

export function createFastTierState(): FastTierState {
  return { tiered: false, affected: new Map(), needsPython: false, seenThreads: new Set() };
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

function isFlexStandard(row: Row): boolean {
  const provider = row.provider;
  if (typeof provider === "string" && SIMPLE_PROVIDER_ID.test(provider)) {
    return FLEX_STANDARD_PROVIDERS.has(provider.toLowerCase());
  }
  return provider === undefined && row.source === "codex";
}

/** `orch_usage.thread_key` for ASCII printable IDs. */
function threadKey(thread: string): string | undefined {
  if (pyStrip(thread) === "" || !PRINTABLE.test(thread)) return undefined;
  return createHash("sha256").update(thread).digest("hex");
}

export type TierEntry = {
  tiered: boolean;
  /** `sha256(tier_thread)` when the row is a fast run we model exactly. */
  fastKey: string | undefined;
  /** True when the row has a slash provider ID or non-ASCII thread ID that Python must weigh. */
  needsPython: boolean;
};

/** Classifies one usage row for fast service-tier checking without retaining the row. */
export function classifyTierUsage(row: Row): TierEntry {
  const tiered = Object.hasOwn(row, "service_tier");
  const { service_tier: tier, tier_thread: thread, provider } = row;
  if (typeof tier !== "string" || typeof thread !== "string" || !RUN_ID.test(thread)) {
    return { tiered, fastKey: undefined, needsPython: false };
  }
  const name = pyStrip(tier).toLowerCase();
  if (name === "" || BASE_STANDARD.has(name)) {
    return { tiered, fastKey: undefined, needsPython: false };
  }
  if (name === "flex" && isFlexStandard(row)) {
    return { tiered, fastKey: undefined, needsPython: false };
  }
  if (
    typeof provider === "string" &&
    !SIMPLE_PROVIDER_ID.test(provider) &&
    POOL_ID.test(provider)
  ) {
    return { tiered, fastKey: undefined, needsPython: true };
  }
  const hasProvider =
    (typeof provider === "string" && SIMPLE_PROVIDER_ID.test(provider)) ||
    row.source === "codex" ||
    row.source === "claude";
  if (!hasProvider) return { tiered, fastKey: undefined, needsPython: false };
  const key = threadKey(thread);
  return key === undefined
    ? { tiered, fastKey: undefined, needsPython: true }
    : { tiered, fastKey: key, needsPython: false };
}

/** Folds one classified tier entry directly into per-thread counts (F1). */
export function applyTierEntry(entry: TierEntry, state: FastTierState): void {
  if (entry.tiered) state.tiered = true;
  if (entry.needsPython) state.needsPython = true;
  if (entry.fastKey !== undefined) {
    state.affected.set(entry.fastKey, (state.affected.get(entry.fastKey) ?? 0) + 1);
  }
}

export type TierCheckContext = {
  checkTiers: () => void;
  flagUnapprovedFast?: boolean | undefined;
  hasApprovedFast?: boolean | undefined;
};

/**
 * Returns the `note: ...` lines Python prints for past unapproved fast runs, or defers when
 * approvals, slash provider IDs, non-ASCII threads, or unrecorded friction require Python.
 */
export function resolveFastTierNotes(context: TierCheckContext, state: FastTierState): string[] {
  if (!state.tiered) return [];
  context.checkTiers();
  if (context.flagUnapprovedFast === false) return [];
  if (state.needsPython) deferNow("a fast service tier needs Python");
  if (state.affected.size === 0) return [];
  if (context.flagUnapprovedFast === undefined || context.hasApprovedFast !== false) {
    deferNow("a fast service tier needs Python");
  }
  let runs = 0;
  for (const key of state.affected.keys()) {
    if (!state.seenThreads.has(key)) deferNow("a fast service tier needs Python");
    runs += state.affected.get(key) ?? 0;
  }
  return [`note: ${runs} past unapproved fast run(s) on ${state.affected.size} thread(s)`];
}
