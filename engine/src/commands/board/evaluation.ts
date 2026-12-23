import { evaluate, readPlans, type ConversationRow } from "../../supervision/entry.ts";
import { action, deferNow } from "../selection/types.ts";
import { THREAD_ID_MAX, type Parsed } from "./args.ts";
import type { Rows } from "./input.ts";
import { conversation } from "./listing.ts";
import { legacySnapshot, planFile, type BoardEnv } from "./sandbox.ts";
import type { Time } from "./state.ts";
import { recoveryLines, requireRecoverable } from "./tick-recovery.ts";

const STALL_MINUTES = 60;

/**
 * `_batch_tick`: the conversations in progress in the folder's plans, their recovery blocks and
 * what the oracle decides about them. A plan the supervision reader cannot take in full and
 * anything that reads children's health or legacy owners defers. `when.claim` evaluates against
 * the claimed days and rewrites the returned lines, so the run under the lock decides the output.
 */
export function report(
  env: BoardEnv,
  parsed: Parsed,
  pdir: string,
  names: readonly string[],
  input: Rows,
  when: Time,
): string[] {
  const { threads, notes } = conversation(input.rows());
  // Python treats a falsy non-string harness as none; the evaluator would compare and store it.
  if (threads.some(({ harness }) => typeof (harness ?? "") !== "string"))
    deferNow("thread harness needs Python");
  const listing = notes.length > 0 && input.listing.coverage === "open" ? {} : input.listing;
  const planned = names.some(planFile);
  if (planned && (parsed.flags.has("--mine") || names.some(legacySnapshot)))
    deferNow("child health and legacy owners need Python");
  const read = planned ? readPlans(pdir, THREAD_ID_MAX, env.home) : { plans: [], unparsed: [] };
  if (read.unparsed.length > 0) deferNow("a plan cannot be read in full");
  const lines: string[] = [];
  when.claim = (claimed) => {
    const found = evaluate({
      now: when.stamp,
      day: when.day,
      plans: read.plans,
      threads: threads as unknown as ConversationRow[],
      listing,
      claimed,
      stall: { minutes: STALL_MINUTES },
    });
    const kinds = new Map<string, number>();
    for (const { classification } of found.observations)
      kinds.set(classification, (kinds.get(classification) ?? 0) + 1);
    const counts = [...kinds]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([kind, count]) => `${count} ${kind}`);
    while (lines.length > 0) lines.pop();
    lines.push(
      "conversations: " + (counts.length > 0 ? counts.join(", ") : "no in-progress items"),
      ...notes.map((note) => "note: " + note),
      ...recoveryLines(pdir, found.selected, found.alerts, claimed, when.day),
      action(found.decisions.join("; ") || "none"),
    );
    return { days: found.days, alerts: found.alerts };
  };
  // Every alert, claimed or not, must be one the blocks can print: decided before the lock.
  requireRecoverable(when.claim({}).alerts, pdir);
  return lines;
}
