// What the batch tick prints or writes after its claim: the worktree note of `worktree_advisory`
// and the actions of `_tick_tier_actions`. Each guard proves there is nothing to say, or defers
// before the lock.
import { join, resolve } from "node:path";

import { requireStandardTiers } from "../ledger/history-host.ts";
import type { BoardEnv } from "./sandbox.ts";
import type { TickHost } from "./state.ts";
import { requireStandardPools } from "./tick-quirks.ts";
import { requireNoFastRuns } from "./tick-runs.ts";
import { readWorktreeAdvisory } from "./worktree-summary.ts";

export { itemLabel } from "./tick-quality-label.ts";

export function worktreeSummary(env: BoardEnv, host: TickHost): string | undefined {
  return readWorktreeAdvisory({
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    env: env.env ?? process.env,
    assets: host.assets?.raw,
  });
}

/**
 * `_tick_tier_actions` gives nothing: the catalog keeps the standard tiers standard, no native
 * pool's settings file sets a fast tier, and no usage row of a thread at work names one. Approvals
 * only matter for a fast tier. Anything else defers.
 */
export function requireNoTierActions(
  env: BoardEnv,
  host: TickHost,
  active: ReadonlySet<string>,
): void {
  const vars = env.env ?? process.env;
  const catalog = requireStandardTiers({ cwd: env.cwd, assetsPath: env.assetsPath, env: vars });
  requireStandardPools(host.assets, catalog, resolve(env.cwd), vars);
  if (host.flagFast)
    requireNoFastRuns(host.assets, catalog, join(host.dir, "ledger.jsonl"), active, {
      env: vars,
      ...(host.pendingCache === undefined ? {} : { pending: host.pendingCache }),
    });
}
