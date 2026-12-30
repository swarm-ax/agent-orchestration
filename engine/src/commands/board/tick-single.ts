// `tick <slug>.threads.json [--managed]`, `tick_cmd`'s single snapshot branch (`_run_tick`,
// `_observe_tick`, `_managed_tick`), for a quiet supervision state: open threads with no stall
// evidence, no earlier tick state and nothing to advise. Every other shape defers to Python before
// the lock, or, if it arises while this run waits for the lock, under it and before any write.
import { persistReducedWrites, type PendingReducedWrite } from "../../host/ledger-cache.ts";
import { handled, type SelectionResult } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import type { BoardEnv } from "./sandbox.ts";
import type { Time } from "./state.ts";
import { tickClock, tickHost } from "./tick-host.ts";
import { readQuiet } from "./tick-single-read.ts";
import { capped, observedLines, record } from "./tick-single-state.ts";
import { targets } from "./tick-single-targets.ts";
import { tierActionLines, tierNotices, worktreeSummary } from "./tick-tiers.ts";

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
    const read = (when: Time) => readQuiet(env, parsed, host, when);
    const now = () => tickClock(parsed, env.env ?? process.env, host.nudgeZone);
    read(now());
    const advisory = worktreeSummary(env, host);
    const seen = record(now(), state, read);
    if (seen === undefined)
      return handled(1, [
        "error: 1 problem(s); action: restore access to valid tick and thread state files",
      ]);
    if (seen.kind === "error") return handled(1, [`error: 1 problem(s); action: ${seen.message}`]);
    const notes = advisory === undefined ? [] : ["note: " + advisory];
    const withHealth = (decision: string): string => {
      const advice = seen.health.action;
      if (advice === null) return decision;
      if (
        decision === "none" ||
        decision === "stop supervision; quiet tick limit reached" ||
        decision === "stop supervision; all items closed"
      )
        return advice;
      return `${decision}; ${advice}`;
    };
    const full = parsed.flags.has("--full");
    const failedWrite = seen.tiers.record?.();
    const tierNotes = [
      ...tierNotices(seen.tiers, full),
      ...(failedWrite === undefined ? [] : [failedWrite]),
    ];
    const decisionLines = (decision: string): string[] => {
      const final = withHealth(decision);
      return tierActionLines(seen.tiers, final === "none" ? "" : final, full);
    };
    if (seen.kind === "paused")
      return handled(0, [
        ...tierNotes,
        ...seen.health.lines,
        ...notes,
        ...decisionLines(seen.holds.join("; ")),
      ]);
    if (seen.kind === "closed")
      return handled(0, [
        ...tierNotes,
        ...seen.health.lines,
        ...notes,
        ...decisionLines(
          seen.holds.length > 0 ? seen.holds.join("; ") : "stop supervision; all items closed",
        ),
      ]);
    const advisoryLines = capped(
      seen.review.advisories.map(([, message]) => `advisory: ${message}`),
    );
    const { crossings, decision } = observedLines(plan, seen);
    const combined = decision === "" ? seen.holds : [...seen.holds, decision];
    return handled(0, [
      ...advisoryLines,
      ...tierNotes,
      ...seen.health.lines,
      ...crossings,
      ...notes,
      ...decisionLines(combined.join("; ") || "none"),
    ]);
  });
}
