import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { openPolicy } from "../../host/policy.ts";
import { defaultStatePrefixes, fold, type StatePrefixes } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent, requireNoAssetsOrLedger } from "../shared/sandbox.ts";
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

export function checkPolicy(env: PlansEnv): void {
  if (openPolicy(env.repoRoot).fields.has("Board"))
    deferNow("repository policy overrides Board options");
}

/** `os.path.realpath(ledger) + ".gates.json"`, the ledger being `ledger.jsonl` beside the assets file. */
export function gateIndexExists(env: PlansEnv): boolean {
  const dir = dirname(resolve(env.cwd, env.assetsPath));
  if (isAbsent(dir)) return false;
  const ledger = join(realpathSync.native(dir), "ledger.jsonl");
  const real = isAbsent(ledger) ? ledger : realpathSync.native(ledger);
  return !isAbsent(`${real}.gates.json`);
}

/**
 * The sandbox the plan commands decide: no assets file, plans or ledger beside it, and a repository
 * policy without `Board` overrides when `policy` is set. A host with an assets file is read through
 * the host layer (`read-host.ts`).
 */
export function requireHost(env: PlansEnv, opts: { policy: boolean }): Host {
  requireNoAssetsOrLedger(resolve(env.cwd, env.assetsPath));
  if (opts.policy) checkPolicy(env);
  const prefixes = defaultStatePrefixes;
  const folded = fold(prefixes);
  return { prefixes, folded, unblocks: true, assets: false, ledger: false, ...FORGE_DEFAULTS };
}
