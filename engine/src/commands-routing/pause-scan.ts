// The pause scan `work_hold` runs before `defer` reads its arguments.
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { viewPlan } from "../commands/plans/plan-file.ts";
import { held, itemHolds } from "../commands/plans/records.ts";
import { itemsLayout } from "../commands/plans/table.ts";
import { isAbsent, planTarget } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

// A plain local ID: no pause lookup can read it as a forge ref, so only its own row matches it.
const localRef = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_.-]*\Z`);

/** `work_hold(ref=...)`: only a host where no plan can pause the item or be unreadable. */
export function requireNoPause(home: string, ref: string): void {
  const folder = join(home, "plans");
  if (isAbsent(folder)) return;
  const names = readdirSync(folder);
  for (const name of names) {
    if (!name.endsWith(".md") || name.endsWith(".log.md")) continue;
    // Links are followed as `_paused_plans` opens them; the names below stay the entry's.
    const path = planTarget(join(folder, name)) ?? deferNow("plan changed");
    const plan = viewPlan(path);
    if (plan.span === undefined) continue;
    const records = itemHolds(plan, itemsLayout(plan));
    if (records.size === 0) continue;
    const snapshot = `${name.slice(0, -".md".length)}.threads.json`;
    if (!localRef.test(ref) || held(records, ref) || names.includes(snapshot))
      deferNow("a plan may pause this item");
  }
}
