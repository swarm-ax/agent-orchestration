// Fast service-tier notes for `history` and `history --usage` (`_history_tier_actions` and
// `_tier_run_actions(..., history=True)` in orch_ledger_reports.py and orch_usage_tiers.py).
// Answers read-only without a write lock or plans scan when every affected thread already has an
// unapproved-fast-tier friction row and no approved_fast grants could match.
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import type { Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
const SIMPLE_PROVIDER_ID = pythonRegex(String.raw`^[a-zA-Z0-9][a-zA-Z0-9._-]*\Z`);
const POOL_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const SHA256_HEX = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const BASE_STANDARD = new Set(["default", "standard", "auto"]);
const FLEX_STANDARD_PROVIDERS = new Set(["codex", "openai"]);

export type FastTierState = {
  tiered: boolean;
  hasFlex: boolean;
  affected: Map<string, number>;
  needsPython: boolean;
  seenThreads: Set<string>;
};

export const createFastTierState = (): FastTierState => ({
  tiered: false,
  hasFlex: false,
  affected: new Map(),
  needsPython: false,
  seenThreads: new Set(),
});

/** Records a `friction` row whose `failure_class` is `unapproved-fast-tier` and valid SHA-256 key. */
export function recordTierFriction(row: Row, state: FastTierState): void {
  if (
    row.event === "friction" &&
    row.failure_class === "unapproved-fast-tier" &&
    typeof row.thread_key === "string" &&
    SHA256_HEX.test(row.thread_key)
  )
    state.seenThreads.add(row.thread_key);
}

const threadKey = (thread: string): string | undefined =>
  pyStrip(thread) === "" || !PRINTABLE.test(thread)
    ? undefined
    : createHash("sha256").update(thread).digest("hex");

export type TierEntry = {
  tiered: boolean;
  hasFlex: boolean;
  fastKey: string | undefined;
  needsPython: boolean;
};

const skipTier = (tiered: boolean, hasFlex = false, needsPython = false): TierEntry => ({
  tiered,
  hasFlex,
  fastKey: undefined,
  needsPython,
});

function flexStatus(row: Row): "standard" | "fast" | "defer" {
  if (row.source === "t3" || row.provider_driver !== undefined) return "defer";
  const provider = row.provider;
  if (typeof provider === "string" && SIMPLE_PROVIDER_ID.test(provider)) {
    const low = provider.toLowerCase();
    if (FLEX_STANDARD_PROVIDERS.has(low)) return "standard";
    return low === "claude" || low === "anthropic" ? "fast" : "defer";
  }
  return provider === undefined && row.source === "codex" ? "standard" : "defer";
}

/** Classifies one usage row for fast service-tier checking without retaining the row. */
export function classifyTierUsage(row: Row): TierEntry {
  const tiered = Object.hasOwn(row, "service_tier");
  const { service_tier: tier, tier_thread: thread, provider } = row;
  if (typeof tier !== "string" || typeof thread !== "string" || !RUN_ID.test(thread))
    return skipTier(tiered);
  const name = pyStrip(tier).toLowerCase();
  const hasFlex = name === "flex";
  if (name === "" || BASE_STANDARD.has(name)) return skipTier(tiered);
  if (hasFlex) {
    const status = flexStatus(row);
    if (status !== "fast") return skipTier(tiered, true, status === "defer");
  }
  if (typeof provider === "string" && !SIMPLE_PROVIDER_ID.test(provider) && POOL_ID.test(provider))
    return skipTier(tiered, hasFlex, true);
  const hasProvider =
    (typeof provider === "string" && SIMPLE_PROVIDER_ID.test(provider)) ||
    row.source === "codex" ||
    row.source === "claude";
  if (!hasProvider) return skipTier(tiered, hasFlex);
  const key = threadKey(thread);
  return key === undefined
    ? skipTier(tiered, hasFlex, true)
    : { tiered, hasFlex, fastKey: key, needsPython: false };
}

/** Folds one classified tier entry directly into per-thread counts (F1). */
export function applyTierEntry(entry: TierEntry, state: FastTierState): void {
  if (entry.tiered) state.tiered = true;
  if (entry.hasFlex) state.hasFlex = true;
  if (entry.needsPython) state.needsPython = true;
  if (entry.fastKey !== undefined) {
    state.affected.set(entry.fastKey, (state.affected.get(entry.fastKey) ?? 0) + 1);
  }
}

export type TierCheckContext = {
  folder?: string | undefined;
  checkTiers: () => void;
  flagUnapprovedFast?: boolean | undefined;
  hasApprovedFast?: boolean | undefined;
};

function localTierQuirks(folder: string | undefined): boolean {
  if (folder === undefined) return false;
  const localPath = join(folder, "catalog.local.yaml");
  if (!existsSync(localPath)) return false;
  try {
    return readFileSync(localPath, "utf8").includes("standard_service_tiers");
  } catch {
    return true;
  }
}

function writeLockUnusable(folder: string | undefined): boolean {
  if (folder === undefined) return false;
  const lockPath = join(folder, "ledger.jsonl.write.lock.sqlite");
  if (!existsSync(lockPath)) return false;
  try {
    if (!lstatSync(lockPath).isFile()) return true;
    accessSync(lockPath, constants.R_OK | constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

/**
 * Returns the `note: ...` lines Python prints for past unapproved fast runs, or defers when
 * approvals, local tier quirks, unusable write lock, slash IDs, or unrecorded friction need Python.
 */
export function resolveFastTierNotes(context: TierCheckContext, state: FastTierState): string[] {
  if (!state.tiered) return [];
  context.checkTiers();
  if (context.flagUnapprovedFast === false) return [];
  if ((state.hasFlex || state.affected.size > 0) && localTierQuirks(context.folder)) {
    deferNow("local quirks change the standard tiers");
  }
  if (state.needsPython) deferNow("a fast service tier needs Python");
  if (state.affected.size === 0) return [];
  if (context.flagUnapprovedFast === undefined || context.hasApprovedFast !== false) {
    deferNow("a fast service tier needs Python");
  }
  if (writeLockUnusable(context.folder)) deferNow("a fast service tier needs Python");
  let runs = 0;
  for (const key of state.affected.keys()) {
    if (!state.seenThreads.has(key)) deferNow("a fast service tier needs Python");
    runs += state.affected.get(key) ?? 0;
  }
  return [`note: ${runs} past unapproved fast run(s) on ${state.affected.size} thread(s)`];
}
