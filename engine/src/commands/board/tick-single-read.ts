// What the single snapshot tick (`tick-single.ts`) reads and requires, both before its lock and
// under it.
import type { Parsed } from "./args.ts";
import type { BoardEnv } from "./sandbox.ts";
import type { TickHost, Time } from "./state.ts";
import { readChildHealth } from "./tick-single-children.ts";
import { readThreads, requireDefaults } from "./tick-single-inputs.ts";
import { managedTick, openPlan, stalePlan } from "./tick-single-plan.ts";
import { readReviewState } from "./tick-single-review.ts";
import type { Seen } from "./tick-single-state.ts";
import { targets } from "./tick-single-targets.ts";
import { readTierChanges } from "./tick-tiers.ts";

/** The state of the snapshot, plan, child health and review history as they are now. */
export function readQuiet(env: BoardEnv, parsed: Parsed, host: TickHost, when: Time): Seen {
  const { path, plan } = targets(env, parsed);
  requireDefaults(host);
  const snap = readThreads(path);
  const open = openPlan(plan, host, snap);
  const health = readChildHealth(plan, host, snap.owner, when.stamp);
  if (open.paused) {
    return {
      kind: "paused",
      holds: open.holds,
      health,
      tiers: readTierChanges(env, host, new Set(), when.stamp),
    };
  }
  if (parsed.flags.has("--managed") && !open.hasSpan) {
    return {
      kind: "error",
      message: "rebuild the managed plan's Current state before supervising",
    };
  }
  const managed = parsed.flags.has("--managed")
    ? managedTick(plan, open, open.threads, host)
    : undefined;
  if (managed?.finished === true || (managed === undefined && open.threads.length === 0)) {
    return {
      kind: "closed",
      holds: open.holds,
      health,
      tiers: readTierChanges(env, host, new Set(), when.stamp),
    };
  }
  const review = readReviewState({
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    env: env.env,
    assetsFlag: parsed.flags.get("--assets"),
    ledgerDir: host.dir,
    repo: snap.repo,
    threads: open.threads,
  });
  const stale = stalePlan(open, open.threads, when, host);
  const active = new Set(open.threads.map((t) => t.id));
  const tiers = readTierChanges(env, host, active, when.stamp, snap.repo);
  return {
    kind: "observed",
    threads: open.threads,
    holds: open.holds,
    ready: managed?.key,
    pending: managed?.pending ?? false,
    stale,
    review,
    health,
    tiers,
  };
}
