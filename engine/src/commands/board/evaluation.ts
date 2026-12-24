import { openPlans } from "../../host/plans.ts";
import { evaluate, type ConversationRow, type PlanInput } from "../../supervision/entry.ts";
import { action, deferNow } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import type { Rows } from "./input.ts";
import { conversation } from "./listing.ts";
import { legacySnapshot, planFile, type BoardEnv } from "./sandbox.ts";
import type { Time } from "./state.ts";
import { recoveryLines, requireRecoverable } from "./tick-recovery.ts";

const STALL_MINUTES = 60;

/** `_conversation_observations`' plans: the board's reader in tick use, as Python reads both. */
function tickPlans(env: BoardEnv, pdir: string): PlanInput[] {
  const input = { cwd: env.cwd, assetsPath: env.assetsPath, env: env.env ?? process.env };
  return (openPlans(input, undefined, pdir, "tick").plans ?? []).map((plan): PlanInput => ({
    slug: plan.slug,
    owner: plan.owner,
    holds: plan.holds,
    items: (plan.rows ?? []).map((row): PlanInput["items"][number] => {
      // Python names an empty ID in its refresh decision; the shared evaluator drops it.
      if (row.needs === false && row.threads.includes(""))
        deferNow("an empty thread ID needs Python");
      return {
        id: row.id,
        state: row.state,
        needs: row.needs !== false,
        threads: row.threads,
        thread_harnesses: row.harnesses,
        held: plan.held.has(row.id),
      };
    }),
  }));
}

/**
 * `_batch_tick`: the conversations in progress in the folder's plans, their recovery blocks and
 * what the oracle decides about them. A plan the board's reader cannot take and anything that
 * reads children's health or legacy owners defers. `when.claim` evaluates against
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
  const listing = notes.length > 0 && input.listing.coverage === "open" ? {} : input.listing;
  const planned = names.some(planFile);
  if (planned && (parsed.flags.has("--mine") || names.some(legacySnapshot)))
    deferNow("child health and legacy owners need Python");
  const plans = planned ? tickPlans(env, pdir) : [];
  const lines: string[] = [];
  when.claim = (claimed) => {
    const found = evaluate({
      now: when.stamp,
      day: when.day,
      plans,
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
