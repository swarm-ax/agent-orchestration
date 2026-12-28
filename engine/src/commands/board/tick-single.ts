// `tick <slug>.threads.json [--managed]`, `tick_cmd`'s single snapshot branch (`_run_tick`,
// `_observe_tick`, `_managed_tick`), for a quiet supervision state: open threads with no stall
// evidence, no earlier tick state and nothing to advise. Every other shape defers to Python before
// the lock.
import { persistReducedWrites, type PendingReducedWrite } from "../../host/ledger-cache.ts";
import { action, handled, type SelectionResult } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import type { BoardEnv } from "./sandbox.ts";
import { tickHost } from "./tick-host.ts";
import { readThreads, requireDefaults, requireNoChildPlans } from "./tick-single-inputs.ts";
import { openPlan, readyKey } from "./tick-single-plan.ts";
import { record } from "./tick-single-state.ts";
import { targets } from "./tick-single-targets.ts";
import { requireNoTierActions, worktreeSummary } from "./tick-tiers.ts";

// The default `tick.max_quiet_ticks`.
const MAX_QUIET = 12;

/** Runs a tick and saves the reduced-ledger caches it read only when it answered with success. */
export function savingCaches(
  env: BoardEnv,
  run: (pendingCache: PendingReducedWrite[]) => SelectionResult,
): SelectionResult {
  const pendingCache: PendingReducedWrite[] = [];
  const result = run(pendingCache);
  if (result.kind === "handled" && result.exitCode === 0)
    persistReducedWrites(pendingCache, env.env ?? process.env);
  return result;
}

/**
 * `tick_cmd` for one existing snapshot and its plan. Everything that may defer is decided before
 * the lock file exists; from there on a failure is the oracle's own exit 1.
 */
export function singleTick(env: BoardEnv, parsed: Parsed): SelectionResult {
  const { path, plan, state } = targets(env, parsed);
  return savingCaches(env, (pendingCache) => {
    const host = { ...tickHost(env, parsed), pendingCache };
    requireDefaults(host);
    const snap = readThreads(path);
    const open = openPlan(plan, host, snap);
    requireNoChildPlans(plan);
    const ready = parsed.flags.has("--managed") ? readyKey(plan, open, snap, host) : undefined;
    requireNoTierActions(env, host, new Set(snap.threads.map((t) => t.id)));
    const advisory = worktreeSummary(env, host);
    const written = record(env, parsed, state, snap.threads, ready);
    if (written === undefined)
      return handled(1, [
        "error: 1 problem(s); action: restore access to valid tick and thread state files",
      ]);
    const decisions = [...open.holds];
    if (written.crossed) decisions.push(`run orch.py item ready ${plan}`);
    else if (written.quiet >= MAX_QUIET && open.holds.length === 0)
      decisions.push("stop supervision; quiet tick limit reached");
    const notes = advisory === undefined ? [] : ["note: " + advisory];
    return handled(0, [...notes, action(decisions.join("; ") || "none")]);
  });
}
