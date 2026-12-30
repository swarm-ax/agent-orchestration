// What the batch tick prints or writes after its claim: the worktree note of `worktree_advisory`
// and the actions of `_tick_tier_actions`. Active fast-run audits can defer before the lock.
import { join, resolve } from "node:path";

import { CAP, PLAN_LINE_MAX } from "../../supervision/text.ts";
import { requireStandardTiers } from "../ledger/history-host.ts";
import { action } from "../selection/types.ts";
import type { BoardEnv } from "./sandbox.ts";
import type { TickHost } from "./state.ts";
import type { TierChanges } from "./tick-pools.ts";
import { readPoolChanges } from "./tick-quirks.ts";
import { requireNoFastRuns } from "./tick-runs.ts";
import { readWorktreeAdvisory } from "./worktree-summary.ts";

export { itemLabel } from "./tick-quality-label.ts";

export function worktreeSummary(env: BoardEnv, host: TickHost, repo?: string): string | undefined {
  return readWorktreeAdvisory({
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    env: env.env ?? process.env,
    assets: host.assets?.raw,
    ...(repo === undefined ? {} : { repo }),
  });
}

/** Evaluate global tier settings and preflight the active-run audit before any tick write. */
export function readTierChanges(
  env: BoardEnv,
  host: TickHost,
  active: ReadonlySet<string>,
): TierChanges {
  const vars = env.env ?? process.env;
  const catalog = requireStandardTiers({ cwd: env.cwd, assetsPath: env.assetsPath, env: vars });
  const changes = readPoolChanges(host.assets, catalog, resolve(env.cwd), vars);
  if (host.flagFast)
    requireNoFastRuns(host.assets, catalog, join(host.dir, "ledger.jsonl"), active, {
      env: vars,
      ...(host.pendingCache === undefined ? {} : { pending: host.pendingCache }),
    });
  return changes;
}

function capped(lines: string[], full: boolean): string[] {
  return full || lines.length <= CAP
    ? lines
    : [...lines.slice(0, CAP), `… ${lines.length - CAP} more (rerun with --full)`];
}

export function tierNotices(changes: TierChanges, full: boolean): string[] {
  return capped([...new Set(changes.notes)], full);
}

export function tierActionLines(changes: TierChanges, decision: string, full: boolean): string[] {
  const actions = [...new Set(changes.actions)];
  const first = actions.at(0);
  if (first === undefined) return [action(decision || "none")];
  if (actions.length === 1) {
    const combined = action(decision === "" ? first : `${first}; then ${decision}`);
    if (Array.from(combined).length <= PLAN_LINE_MAX || decision === "") return [combined];
    return [`next: ${decision}`, action(first)];
  }
  return [
    ...capped(
      actions.map((step) => `note: ${step}`),
      full,
    ),
    ...(decision === "" ? [] : [`next: ${decision}`]),
    action(
      "apply the service-tier changes listed above" +
        (decision === "" ? "" : "; then follow the next step"),
    ),
  ];
}

/** The batch tick prints notices and actions together after its conversation report. */
export function tierLines(changes: TierChanges, decision: string, full: boolean): string[] {
  return [...tierNotices(changes, full), ...tierActionLines(changes, decision, full)];
}
