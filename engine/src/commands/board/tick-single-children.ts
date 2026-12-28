// The child-plan guard of the single snapshot tick (`tick-single.ts`).
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { readBoardPlan, type Plan } from "./board-plans.ts";
import type { TickHost } from "./state.ts";

const SPEAKS_OF_REPORTS = pythonRegex(String.raw`reports\s+to`, "i");

/**
 * `discover_children` finds nothing: no other plan beside this one names who it reports to, and no
 * open row of a coordinator's plan links the owner of another.
 */
export function requireNoChildPlans(plan: string, host: TickHost, snapshotOwner: string): void {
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
    if (other && SPEAKS_OF_REPORTS.test(readFileSync(path, "utf8")))
      deferNow("child health needs Python");
    const record = readBoardPlan(path, name.slice(0, -".md".length), "tick", folded);
    if (!other) coordinator = record.owner ?? snapshotOwner;
    plans.push(record);
  }
  const found = host.children(plans, coordinator, new Date().toISOString());
  if (found.lines.length > 0) deferNow("child health needs Python");
}
