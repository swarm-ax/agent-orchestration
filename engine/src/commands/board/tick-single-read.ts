// What the single snapshot tick (`tick-single.ts`) reads and requires, both before its lock and
// under it.
import type { Parsed } from "./args.ts";
import type { BoardEnv } from "./sandbox.ts";
import type { TickHost } from "./state.ts";
import { requireNoChildPlans } from "./tick-single-children.ts";
import { readThreads, requireDefaults } from "./tick-single-inputs.ts";
import { openPlan, readyKey } from "./tick-single-plan.ts";
import type { Seen } from "./tick-single-state.ts";
import { targets } from "./tick-single-targets.ts";
import { requireNoTierActions } from "./tick-tiers.ts";

/** The quiet state of the snapshot and plan as they are now; anything else defers. */
export function readQuiet(env: BoardEnv, parsed: Parsed, host: TickHost): Seen {
  const { path, plan } = targets(env, parsed);
  requireDefaults(host);
  const snap = readThreads(path);
  const open = openPlan(plan, host, snap);
  requireNoChildPlans(plan, host, snap.owner);
  const ready = parsed.flags.has("--managed") ? readyKey(plan, open, snap, host) : undefined;
  requireNoTierActions(env, host, new Set(snap.threads.map((t) => t.id)));
  return { threads: snap.threads, holds: open.holds, ready };
}
