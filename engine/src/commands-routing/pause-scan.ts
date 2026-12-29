// The pause scan `work_hold` runs before `defer` reads its arguments.
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { pyStrip } from "../commands-plans/types.ts";
import { viewPlan } from "../commands/plans/plan-file.ts";
import {
  matchingPauseScope,
  pauseLayout,
  readPauseSnapshot,
  readRecords,
  type SnapshotThread,
} from "../commands/plans/records.ts";
import { isAbsent, planTarget } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

// `work_hold` supplies `query_repo`/`aliases` only for a bare `#<n>` ref; other refs match without them.
const bareNumberRef = pythonRegex(String.raw`^#[0-9]+\Z`);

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
    if (bareNumberRef.test(pyStrip(ref))) deferNow("a plan may pause this item");
    const named = plan.path === entryPath ? plan : { ...plan, path: entryPath };
    const layout = pauseLayout(named);
    const snapshot = `${name.slice(0, -".md".length)}.threads.json`;
    const scope = matchingPauseScope(named, layout, records, ref, "", () =>
      names.includes(snapshot)
        ? readPauseSnapshot(entryPath).threads
        : new Map<string, SnapshotThread>(),
    );
    if (scope !== undefined) deferNow("a plan may pause this item");
  }
}
