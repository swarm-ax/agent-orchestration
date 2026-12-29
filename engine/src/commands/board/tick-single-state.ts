// The state file of the single snapshot tick (`tick-single.ts`), written under Python's lock.
import { PLAN_LINE_MAX, shellQuote, width } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import type { Parsed } from "./args.ts";
import type { BoardEnv } from "./sandbox.ts";
import { writeAtomic } from "./snapshot.ts";
import { clock, type Time } from "./state.ts";
import { isNonRegularFile } from "./tick-quality.ts";
import type { Thread } from "./tick-single-inputs.ts";
import type { StaleHint } from "./tick-single-plan.ts";

/** What the state and the output come from. */
export type Seen =
  | { kind: "paused"; holds: readonly string[] }
  | { kind: "closed"; holds: readonly string[] }
  | {
      kind: "observed";
      threads: readonly Thread[];
      holds: readonly string[];
      ready: string | undefined;
      pending: boolean;
      stale: StaleHint | undefined;
    };

const quoted = (pairs: readonly string[][]): string =>
  `[${pairs.map((pair) => `[${pair.map((v) => JSON.stringify(v)).join(", ")}]`).join(", ")}]`;

/** `_plan_refresh_action` for a stale plan. */
const staleAction = (plan: string): string =>
  `record the current state: fill <item-id> and <current-state>, then run orch.py item ${shellQuote(plan)} '<item-id>' --state '<current-state>'`;

/** `_observe_tick`'s crossing lines and action decision, honoring `PLAN_LINE_MAX`. */
export function observedLines(
  plan: string,
  seen: Extract<Seen, { kind: "observed" }>,
): { crossings: string[]; decision: string } {
  const details = seen.stale === undefined ? [] : ["plan Items need a refresh"];
  const actions: string[] = [];
  if (seen.stale !== undefined)
    actions.push(`wake orchestrator for 1 threshold crossing(s); ${staleAction(plan)}`);
  if (seen.ready !== undefined || seen.pending) actions.push(`run orch.py item ready ${plan}`);
  const joined = actions.join("; then ");
  const overLimit = actions.length > 1 && width("action: " + joined) > PLAN_LINE_MAX;
  return {
    crossings: (overLimit ? [...actions, ...details] : details).map((line) => "crossing: " + line),
    decision: overLimit ? "follow the listed actions in order" : joined,
  };
}

/**
 * `get_now`, then `_observe_tick`'s first state write under the permanent lock, from what `read`
 * finds there; a deferral from `read` releases the lock with nothing written. `undefined` is
 * Python's exit 1.
 */
export function record(
  env: BoardEnv,
  parsed: Parsed,
  statePath: string,
  read: (when: Time) => Seen,
): Seen | undefined {
  const when = clock(parsed, env.env ?? process.env);
  const lock = statePath + ".lock.sqlite";
  let locked: ReturnType<typeof holdLockDb>;
  try {
    locked = holdLockDb(lock);
  } catch {
    if (isNonRegularFile(lock)) return deferNow("lock path is not a regular file");
    return undefined;
  }
  try {
    const seen = read(when);
    if (seen.kind !== "observed") return seen;
    const members = seen.threads
      .map((t): string[] => [t.id, t.ref])
      .sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : 1));
    // No earlier state: a ready key or stale plan is a crossing, else this is the first quiet tick.
    const active = [
      ...(seen.stale === undefined ? [] : [seen.stale.key]),
      ...(seen.ready === undefined ? [] : [seen.ready]),
    ];
    const quiet = active.length > 0 || seen.pending ? 0 : 1;
    const staleField =
      seen.stale === undefined ? "" : `, "stale_hint_day": ${JSON.stringify(seen.stale.day)}`;
    const activeJson = `[${active.map((value) => JSON.stringify(value)).join(", ")}]`;
    const text = `{"ts": ${JSON.stringify(when.stamp)}, "members": ${quoted(members)}, "quiet": ${quiet}, "active": ${activeJson}${staleField}}\n`;
    return writeAtomic(statePath, text) ? seen : undefined;
  } finally {
    locked.release();
  }
}
