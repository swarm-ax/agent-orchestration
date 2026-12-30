// The pause scan `work_hold` runs before `defer` reads its arguments.
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { viewPlan } from "../commands/plans/plan-file.ts";
import {
  matchingPauseScope,
  pauseLayout,
  readPauseSnapshot,
  readRecords,
} from "../commands/plans/records.ts";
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
    const entryPath = join(folder, name);
    // Links are followed as `_paused_plans` opens them; the names below stay the entry's.
    const path = planTarget(entryPath) ?? deferNow("plan changed");
    const plan = viewPlan(path);
    if (plan.span === undefined) continue;
    const { records } = readRecords(plan);
    if (records.size === 0) continue;
    if (!localRef.test(ref)) deferNow("a plan may pause this item");
    const named = plan.path === entryPath ? plan : { ...plan, path: entryPath };
    const layout = pauseLayout(named);
    const snapshot = `${name.slice(0, -".md".length)}.threads.json`;
    const scope = matchingPauseScope(named, layout, records, ref, "", () =>
      names.includes(snapshot) ? readPauseSnapshot(entryPath).threads : new Map(),
    );
    if (scope !== undefined) deferNow("a plan may pause this item");
  }
}
