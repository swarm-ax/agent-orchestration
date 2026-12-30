import { resolve } from "node:path";

import { isWholeDecimal, preference } from "../../core/assets.ts";
import { hasDroppedGitStateEnv } from "../../core/git-exec.ts";
import { openPolicy } from "../../host/policy.ts";
import { defaultStatePrefixes, fold, type StatePrefixes } from "../../plan-catalog/states.ts";
import { indexedLedger } from "../ledger/gate-context.ts";
import { deferNow } from "../shared/result.ts";
import { requireNoAssetsOrLedger } from "../shared/sandbox.ts";
import type { PlansEnv } from "./plan-file.ts";

/** The settings of a host that has an assets file: what `_board_options` gives the plan commands. */
export type Host = {
  /** `board.state_prefixes` merged over the defaults, as written (the JSON of `item ready --json`). */
  readonly prefixes: StatePrefixes;
  /** The same lists casefolded, for `_state_kind`. */
  readonly folded: StatePrefixes;
  /** `plans.warn_blocked_without_friction`: a row that stops being blocked leaves an `orch:unblocked` marker. */
  readonly unblocks: boolean;
  /** Whether an assets file exists (the plans directory beside it may hold other plans). */
  readonly assets: boolean;
  /** Whether a ledger (active, rotated or its gate index) sits beside the assets (done-transitions read it for the retro advisory). */
  readonly ledger: boolean;
  /** `board.default_repo` as `_plan_repo` falls back to it: a forge repo, or undefined. */
  readonly defaultRepo: string | undefined;
  /** `board.forge_batch_size`: the default 100, or undefined when the assets set it. */
  readonly forgeBatch: number | undefined;
};

export const FORGE_DEFAULTS = { defaultRepo: undefined, forgeBatch: 100 } as const;
const DEFAULT_FOLDED = fold(defaultStatePrefixes);

export const defaultHost = (ledger = false): Host => ({
  prefixes: defaultStatePrefixes,
  folded: DEFAULT_FOLDED,
  unblocks: true,
  assets: false,
  ledger,
  ...FORGE_DEFAULTS,
});

export function itemGateLedger(env: PlansEnv, assetsPath: string): string | undefined {
  if (hasDroppedGitStateEnv(env.env, []))
    deferNow("Git state variables need Python before selecting repository policy");
  return indexedLedger({ ...env, assetsPath });
}

export function intPref(
  raw: Parameters<typeof preference>[0],
  key: string,
  min: number,
  fallback: number,
): number {
  const boardMap = preference(raw, "board");
  if (boardMap instanceof Map && isWholeDecimal(boardMap, key)) return fallback;
  const v = preference(raw, `board.${key}`);
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= 2 ** 31 - 1
    ? v
    : fallback;
}

export function checkPolicy(env: PlansEnv): void {
  if (openPolicy(env.repoRoot).fields.has("Board"))
    deferNow("repository policy overrides Board options");
}

/**
 * The sandbox the plan commands decide: no assets file, plans or ledger beside it, and a repository
 * policy without `Board` overrides when `policy` is set. A host with an assets file is read through
 * the host layer (`read-host.ts`).
 */
export function requireHost(env: PlansEnv, opts: { policy: boolean; indexed?: boolean }): Host {
  requireNoAssetsOrLedger(resolve(env.cwd, env.assetsPath), opts.indexed);
  if (opts.policy) checkPolicy(env);
  return defaultHost(opts.indexed === true);
}
