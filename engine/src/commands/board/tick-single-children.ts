// The child-plan health reader of the single snapshot tick (`tick-single.ts`).
import { lstatSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { deferNow } from "../selection/types.ts";
import { readBoardPlan, type Plan } from "./board-plans.ts";
import type { ChildHealthResult } from "./child-summary.ts";
import { absent } from "./sandbox.ts";
import type { TickHost } from "./state.ts";

/**
 * `discover_children` + `summarize` for the single snapshot tick (`orch_child_health.tick_snapshot`).
 */
export function readChildHealth(
  plan: string,
  host: TickHost,
  snapshotOwner: string | undefined,
  now: string,
): ChildHealthResult {
  if (absent(plan)) return { lines: [], action: null };
  const dir = dirname(plan);
  const folded = host.assets?.board.folded;
  const plans: Plan[] = [];
  let coordinator = snapshotOwner;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".md") || name.endsWith(".log.md")) continue;
    const path = join(dir, name);
    if (!lstatSync(path).isFile() || statSync(path).size > 1024 * 1024)
      deferNow("child health needs Python");
    const other = name !== basename(plan);
    const record = readBoardPlan(path, name.slice(0, -".md".length), "tick", folded);
    if (!other) coordinator = record.owner ?? snapshotOwner;
    plans.push(record);
  }
  return host.children(plans, coordinator, now);
}
