import type { YamlMap } from "../../core/yaml.ts";
import { deferNow } from "../selection/types.ts";
import type { BoardEnv } from "./sandbox.ts";
import type { TickHost } from "./state.ts";
import { latestRuns, UNMODELLED } from "./tick-fast-rows.ts";
import { frictionRow, recordFriction, switchAction } from "./tick-friction.ts";
import { approvedFast, conditionalGrant } from "./tick-grants.ts";
import type { TierChanges } from "./tick-pools.ts";
import { fastPools } from "./tick-quirks.ts";
import { hasFastRuns } from "./tick-runs.ts";

export function addFastRuns(
  changes: TierChanges,
  env: BoardEnv,
  host: TickHost,
  catalog: YamlMap,
  ledger: string,
  active: ReadonlySet<string>,
  now: string,
  repo: string | undefined,
): void {
  const vars = env.env ?? process.env;
  const found = hasFastRuns(host.assets, catalog, ledger, active, {
    env: vars,
    ...(host.pendingCache === undefined ? {} : { pending: host.pendingCache }),
  });
  if (!found) return;
  const friction: Record<string, string>[] = [];
  let ambiguous = 0;
  for (const { row, thread, tier } of [...latestRuns(ledger, active, now)].reverse()) {
    const { providers, fast } = fastPools(catalog, host.assets, row, tier);
    if (fast === undefined) deferNow(UNMODELLED);
    if (fast !== true) continue;
    if (providers.some((id) => conditionalGrant(host.assets, id))) deferNow(UNMODELLED);
    const approved = providers.map((id) => approvedFast(host.assets, id, tier, now).now);
    if (approved.includes(true)) {
      if (approved.includes(false)) ambiguous++;
      continue;
    }
    changes.actions.push(switchAction(thread));
    friction.push(frictionRow(row, thread, now, repo));
  }
  if (ambiguous > 0)
    changes.runNotes = [
      `note: ${ambiguous} fast run(s) have ambiguous provider approval; run orch.py probe before dispatch and record the provider and selection context with orch.py log`,
    ];
  if (friction.length > 0) changes.record = recordFriction(env, host, ledger, friction);
}
