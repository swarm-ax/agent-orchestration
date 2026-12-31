// The state file of the single snapshot tick (`tick-single.ts`), written under Python's lock.
import { PLAN_LINE_MAX, shellQuote, width } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { writeAtomic } from "./snapshot.ts";
import type { Time } from "./state.ts";
import type { TierChanges } from "./tick-pools.ts";
import { isNonRegularFile } from "./tick-quality.ts";
import type { Thread } from "./tick-single-inputs.ts";
import type { StaleHint } from "./tick-single-plan.ts";

type HealthSummary = { readonly lines: readonly string[]; readonly action: string | null };
type ReviewSummary = {
  readonly crossings: ReadonlyArray<readonly [string, string]>;
  readonly advisories: ReadonlyArray<readonly [string, string]>;
};

/** What the state and the output come from. */
export type Seen =
  | { kind: "error"; message: string }
  | ({ tiers: TierChanges } & (
      | { kind: "paused"; holds: readonly string[]; health: HealthSummary }
      | { kind: "closed"; holds: readonly string[]; health: HealthSummary }
      | {
          kind: "observed";
          threads: readonly Thread[];
          holds: readonly string[];
          ready: string | undefined;
          pending: boolean;
          stale: StaleHint | undefined;
          review: ReviewSummary;
          health: HealthSummary;
        }
    ));

const quoted = (pairs: readonly string[][]): string =>
  `[${pairs.map((pair) => `[${pair.map((v) => JSON.stringify(v)).join(", ")}]`).join(", ")}]`;

const CAP = 10;
/** `orch_core._capped` (without `--full`, which single-plan tick defers). */
export const capped = (items: readonly string[], limit = CAP): string[] =>
  items.length <= limit
    ? [...items]
    : [...items.slice(0, limit), `… ${items.length - limit} more (rerun with --full)`];

/** `_plan_refresh_action` for a stale plan. */
const staleAction = (plan: string): string =>
  `record the current state: fill <item-id> and <current-state>, then run orch.py item ${shellQuote(plan)} '<item-id>' --state '<current-state>'`;

/** `_observe_tick`'s crossing lines and action decision, honoring `PLAN_LINE_MAX` and `CAP`. */
export function observedLines(
  plan: string,
  seen: Extract<Seen, { kind: "observed" }>,
): { crossings: string[]; decision: string } {
  const details = [
    ...seen.review.crossings.map(([, message]) => message),
    ...(seen.stale === undefined ? [] : ["plan Items need a refresh"]),
  ];
  const crossingCount = seen.review.crossings.length + (seen.stale === undefined ? 0 : 1);
  const actions: string[] = [];
  if (crossingCount > 0) {
    const hint = seen.stale === undefined ? "" : `; ${staleAction(plan)}`;
    actions.push(`wake orchestrator for ${crossingCount} threshold crossing(s)${hint}`);
  }
  if (seen.ready !== undefined || seen.pending) actions.push(`run orch.py item ready ${plan}`);
  const joined = actions.join("; then ");
  const overLimit = actions.length > 1 && width("action: " + joined) > PLAN_LINE_MAX;
  return {
    crossings: capped(overLimit ? [...actions, ...details] : details).map(
      (line) => "crossing: " + line,
    ),
    decision: overLimit ? "follow the listed actions in order" : joined,
  };
}

/**
 * `get_now`, then `_observe_tick`'s first state write under the permanent lock, from what `read`
 * finds there; a deferral from `read` releases the lock with nothing written. `undefined` is
 * Python's exit 1.
 */
export function record(
  when: Time,
  statePath: string,
  read: (when: Time) => Seen,
): Seen | undefined {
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
    // No earlier state: every crossing is new, else this is the first quiet tick.
    const active = [
      ...seen.review.crossings.map(([key]) => key),
      ...(seen.stale === undefined ? [] : [seen.stale.key]),
      ...(seen.ready === undefined ? [] : [seen.ready]),
    ];
    const quiet = active.length > 0 || seen.pending ? 0 : 1;
    const advisoryKeys = seen.review.advisories.map(([key]) => key);
    const advisoryField =
      advisoryKeys.length === 0
        ? ""
        : `, "protocol_advisories": [${advisoryKeys.map((value) => JSON.stringify(value)).join(", ")}]`;
    const staleField =
      seen.stale === undefined ? "" : `, "stale_hint_day": ${JSON.stringify(seen.stale.day)}`;
    const activeJson = `[${active.map((value) => JSON.stringify(value)).join(", ")}]`;
    const text = `{"ts": ${JSON.stringify(when.stamp)}, "members": ${quoted(members)}, "quiet": ${quiet}, "active": ${activeJson}${advisoryField}${staleField}}\n`;
    return writeAtomic(statePath, text) ? seen : undefined;
  } finally {
    locked.release();
  }
}
