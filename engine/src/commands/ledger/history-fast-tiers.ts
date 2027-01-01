// Fast service-tier notes for `history` and `history --usage` (`_history_tier_actions` and
// `_tier_run_actions(..., history=True)` in orch_ledger_reports.py and orch_usage_tiers.py).
// Answers when every affected thread already has an unapproved-fast-tier friction row and no
// approved_fast grants could match, confirming write-lock usability via `tryLockDb`.
import { createHash } from "node:crypto";
import { join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import type { Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import { LEDGER_LOCK, readExistingHostIdValue } from "./store.ts";

const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
const SIMPLE_PROVIDER_ID = pythonRegex(String.raw`^[a-zA-Z0-9][a-zA-Z0-9._-]*\Z`);
const POOL_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const SHA256_HEX = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const BASE_STANDARD = new Set(["default", "standard", "auto"]);

export type FastTierState = {
  tiered: boolean;
  affected: Map<string, number>;
  needsPython: boolean;
  seenThreads: Set<string>;
};

export const createFastTierState = (): FastTierState => ({
  tiered: false,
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

export type TierEntry = {
  tiered: boolean;
  fastKey: string | undefined;
  needsPython: boolean;
};

const skipTier = (tiered: boolean, needsPython = false): TierEntry => ({
  tiered,
  fastKey: undefined,
  needsPython,
});

/** Classifies one usage row for fast service-tier checking without retaining the row. */
export function classifyTierUsage(row: Row): TierEntry {
  const tiered = Object.hasOwn(row, "service_tier");
  const { service_tier: tier, tier_thread: thread, provider } = row;
  if (typeof tier !== "string" || typeof thread !== "string") return skipTier(tiered);
  if (!ASCII.test(tier)) return skipTier(tiered, true);
  const name = pyStrip(tier).toLowerCase();
  if (name === "" || BASE_STANDARD.has(name)) return skipTier(tiered);
  if (pyStrip(thread) === "" || !PRINTABLE.test(thread)) return skipTier(tiered, true);
  if (!RUN_ID.test(thread)) return skipTier(tiered);
  if (typeof provider === "string" && !SIMPLE_PROVIDER_ID.test(provider) && POOL_ID.test(provider))
    return skipTier(tiered, true);
  const hasProvider =
    (typeof provider === "string" && SIMPLE_PROVIDER_ID.test(provider)) ||
    row.source === "codex" ||
    row.source === "claude";
  if (!hasProvider) {
    if (name === "flex" && !(row.source === "t3" && row.provider_driver === "codex"))
      return skipTier(tiered, true);
    return skipTier(tiered);
  }
  if (name === "flex") return skipTier(tiered, true);
  return {
    tiered,
    fastKey: createHash("sha256").update(thread).digest("hex"),
    needsPython: false,
  };
}

/** Folds one classified tier entry directly into per-thread counts. */
export function applyTierEntry(entry: TierEntry, state: FastTierState): void {
  if (entry.tiered) state.tiered = true;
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
  env?: Readonly<Record<string, string | undefined>> | undefined;
};

/**
 * Returns the `note: ...` lines Python prints for past unapproved fast runs, or defers when
 * approvals, `flex`, slash provider IDs, non-ASCII `tier_thread`, unrecorded friction, or an
 * unusable/busy write lock need Python. `tryLockDb` runs strictly last, before printing anything.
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
  if (context.folder !== undefined) {
    // Match Python's `store.commit`: if `host-id` is missing, defer before creating the lock file.
    if (context.env !== undefined) readExistingHostIdValue(context.env);
    const lockPath = join(context.folder, `ledger.jsonl${LEDGER_LOCK}`);
    let handle: ReturnType<typeof tryLockDb>;
    try {
      handle = tryLockDb(lockPath);
    } catch {
      return deferNow("a fast service tier needs Python");
    }
    if (handle === undefined) return deferNow("a fast service tier needs Python");
    try {
      // Lock acquired and validated: Python's commit will succeed without writing.
    } finally {
      handle.release();
    }
  }
  return [`note: ${runs} past unapproved fast run(s) on ${state.affected.size} thread(s)`];
}
