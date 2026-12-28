// `tick <slug>.threads.json [--managed]`, `tick_cmd`'s single snapshot branch (`_run_tick`,
// `_observe_tick`, `_managed_tick`), for a quiet supervision state: open threads with no stall
// evidence, no earlier tick state and nothing to advise. Every other shape defers to Python before
// the lock, or, if it arises while this run waits for the lock, under it and before any write.
import { persistReducedWrites, type PendingReducedWrite } from "../../host/ledger-cache.ts";
import { action, handled, type SelectionResult } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import type { BoardEnv } from "./sandbox.ts";
import { tickHost } from "./tick-host.ts";
import { readQuiet } from "./tick-single-read.ts";
import { record } from "./tick-single-state.ts";
import { targets } from "./tick-single-targets.ts";
import { worktreeSummary } from "./tick-tiers.ts";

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
 * `tick_cmd` for one existing snapshot and its plan. `read` runs before the lock, so an unsupported
 * host creates no lock file, and again under it, where `_run_tick` reads: what changed during the
 * wait is answered anew or defers. Assets, policy and the worktree note stay as read before the
 * lock, as in Python.
 */
export function singleTick(env: BoardEnv, parsed: Parsed): SelectionResult {
  const { plan, state } = targets(env, parsed);
  return savingCaches(env, (pendingCache) => {
    const host = { ...tickHost(env, parsed), pendingCache };
    const read = () => readQuiet(env, parsed, host);
    read();
    const advisory = worktreeSummary(env, host);
    const seen = record(env, parsed, state, read);
    if (seen === undefined)
      return handled(1, [
        "error: 1 problem(s); action: restore access to valid tick and thread state files",
      ]);
    const decisions = [...seen.holds];
    if (seen.ready !== undefined) decisions.push(`run orch.py item ready ${plan}`);
    const notes = advisory === undefined ? [] : ["note: " + advisory];
    return handled(0, [...notes, action(decisions.join("; ") || "none")]);
  });
}
