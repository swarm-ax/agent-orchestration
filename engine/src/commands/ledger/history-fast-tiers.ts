// Fast service-tier notes for `history` and `history --usage` (`_history_tier_actions` and
// `_tier_run_actions(..., history=True)` in orch_ledger_reports.py and orch_usage_tiers.py).
// Loads the effective catalog ONCE after policy precedence, locking strictly last.
import { createHash } from "node:crypto";
import { join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import type { Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import type { TierSource } from "./history-assets.ts";
import { loadFastTierMatcher, type TierShape } from "./history-fast-tier-resolve.ts";
import { LEDGER_LOCK, readExistingHostIdValue } from "./store.ts";

export { loadFastTierMatcher, type TierShape };

const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
const SIMPLE_ID = pythonRegex(String.raw`^[a-zA-Z0-9][a-zA-Z0-9._-]*\Z`);
const POOL_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const SHA256_HEX = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);

type TierGroup = { shape: TierShape; threads: Map<string, number> };
export type TierEntry = undefined | true | null | { sig: string; shape: TierShape; thread: string };
export type FastTierState = {
  tiered: boolean;
  needsPython: boolean;
  seenThreads: Set<string>;
  groups: Map<string, TierGroup>;
};
export type TierCheckContext = {
  readonly folder?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly tierSource?: TierSource | undefined;
  checkTiers: () => void;
};

export const createFastTierState = (): FastTierState => ({
  tiered: false,
  needsPython: false,
  seenThreads: new Set(),
  groups: new Map(),
});

/** Records an `unapproved-fast-tier` friction row with a valid SHA-256 `thread_key`. */
export function recordTierFriction(row: Row, state: FastTierState): void {
  if (
    row.event === "friction" &&
    row.failure_class === "unapproved-fast-tier" &&
    typeof row.thread_key === "string" &&
    SHA256_HEX.test(row.thread_key)
  )
    state.seenThreads.add(row.thread_key);
}
function pyTruthy(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === 0 || v === "") return false;
  if (typeof v !== "object") return true;
  if (Object.hasOwn(v, "\0float")) return (v as Record<string, unknown>)["\0float"] !== 0;
  return Object.keys(v).length > 0;
}
function tierShape(row: Row, tier: string): TierShape {
  const { provider: rawProv, source: rawSrc, provider_driver: rawDrv } = row;
  const source = rawSrc === "codex" || rawSrc === "claude" || rawSrc === "t3" ? rawSrc : undefined;
  const provider = typeof rawProv === "string" && SIMPLE_ID.test(rawProv) ? rawProv : undefined;
  const isT3Pool = source === "t3" && provider !== undefined;
  const rawModel = pyTruthy(row.model) ? row.model : row.requested_model;
  return {
    tier,
    source,
    provider,
    driver: isT3Pool && typeof rawDrv === "string" ? rawDrv : undefined,
    model: isT3Pool && typeof rawModel === "string" ? rawModel : undefined,
  };
}

/** Captures the compact tier context of one usage row without retaining raw rows or hashing. */
export function captureTierRow(row: Row): TierEntry {
  if (!Object.hasOwn(row, "service_tier")) return undefined;
  const { service_tier: tier, tier_thread: thread, provider: rawProv } = row;
  if (typeof tier !== "string" || typeof thread !== "string") return true;
  if (!ASCII.test(tier)) return null;
  const tierLower = pyStrip(tier).toLowerCase();
  if (tierLower === "") return true;
  if (!PRINTABLE.test(thread)) return null;
  if (!RUN_ID.test(thread)) return true;
  if (typeof rawProv === "string" && !SIMPLE_ID.test(rawProv) && POOL_ID.test(rawProv)) return null;
  const shape = tierShape(row, tierLower);
  const sig = `${tierLower}\0${shape.source ?? ""}\0${shape.provider ?? ""}\0${shape.driver ?? ""}\0${shape.model ?? ""}`;
  return { sig, shape, thread };
}

/** Folds one captured tier entry into deduplicated per-signature thread counts. */
export function applyTierEntry(entry: TierEntry, state: FastTierState): void {
  if (entry === undefined) return;
  state.tiered = true;
  if (entry === true) return;
  if (entry === null) {
    state.needsPython = true;
    return;
  }
  const group = state.groups.get(entry.sig) ?? { shape: entry.shape, threads: new Map() };
  state.groups.set(entry.sig, group);
  group.threads.set(entry.thread, (group.threads.get(entry.thread) ?? 0) + 1);
}

function collectAffected(state: FastTierState, isFast: (s: TierShape) => boolean) {
  const affected = new Map<string, number>();
  for (const { shape, threads } of state.groups.values()) {
    if (!isFast(shape)) continue;
    for (const thread of threads.keys()) {
      const key = createHash("sha256").update(thread).digest("hex");
      affected.set(key, (affected.get(key) ?? 0) + (threads.get(thread) ?? 0));
    }
  }
  return affected;
}

function probeWriteLock(folder: string, env: TierCheckContext["env"], reason: string): void {
  if (env !== undefined) readExistingHostIdValue(env);
  let handle: ReturnType<typeof tryLockDb>;
  try {
    handle = tryLockDb(join(folder, `ledger.jsonl${LEDGER_LOCK}`));
  } catch {
    return deferNow(reason);
  }
  if (handle === undefined) return deferNow(reason);
  try {
    // Validated: Python's commit will succeed without writing.
  } finally {
    handle.release();
  }
}

/** Returns `note: ...` for recorded fast runs after policy precedence and `beforeLock`; locks last. */
export function resolveFastTierNotes(
  context: TierCheckContext,
  state: FastTierState,
  beforeLock?: () => void,
  reason = "a fast service tier needs Python",
  loadedMatcher?: (shape: TierShape) => boolean,
): string[] {
  const skip = (): string[] => (beforeLock?.(), []);
  if (!state.tiered) return skip();
  const source = context.tierSource;
  if (source === undefined) {
    context.checkTiers();
    return state.needsPython || state.groups.size > 0 ? deferNow(reason) : skip();
  }
  if (source.policyErrors) deferNow("policy errors may warn");
  // Check policy precedence BEFORE opening the catalog.
  if (source.flagUnapprovedFast === false) return skip();
  if (source.flagUnapprovedFast === undefined) deferNow("usage.flag_unapproved_fast");
  const isFast = loadedMatcher ?? loadFastTierMatcher(source.host, source.loadView());
  if (state.needsPython) deferNow(reason);
  const affected = collectAffected(state, isFast);
  if (affected.size === 0) return skip();
  if (source.hasApprovedFast) deferNow(reason);
  let runs = 0;
  for (const key of affected.keys()) {
    if (!state.seenThreads.has(key)) deferNow(reason);
    runs += affected.get(key) ?? 0;
  }
  beforeLock?.();
  if (context.folder !== undefined) probeWriteLock(context.folder, context.env, reason);
  return [`note: ${runs} past unapproved fast run(s) on ${affected.size} thread(s)`];
}
