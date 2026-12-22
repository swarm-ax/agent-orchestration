import { evaluate, readPlans, type ConversationRow } from "../../supervision/entry.ts";
import { action, deferNow } from "../selection/types.ts";
import { THREAD_ID_MAX, type Parsed } from "./args.ts";
import type { Rows } from "./input.ts";
import { conversation } from "./listing.ts";
import { legacySnapshot, planFile, type BoardEnv } from "./sandbox.ts";
import type { Time } from "./state.ts";

const STALL_MINUTES = 60;

/**
 * `_batch_tick` before the claim: the conversations in progress in the folder's plans and what
 * the oracle decides about them. A conversation that needs recovery steps, a plan the supervision
 * reader cannot take in full and anything that reads children's health or legacy owners defers.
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
  const read = planned ? readPlans(pdir, THREAD_ID_MAX, env.home) : { plans: [], unparsed: [] };
  if (read.unparsed.length > 0) deferNow("a plan cannot be read in full");
  const found = evaluate({
    now: when.stamp,
    day: when.day,
    plans: read.plans,
    threads: threads as unknown as ConversationRow[],
    listing,
    stall: { minutes: STALL_MINUTES },
  });
  if (found.alerts.length > 0) deferNow("conversations that need recovery steps");
  const kinds = new Map<string, number>();
  for (const { classification } of found.observations)
    kinds.set(classification, (kinds.get(classification) ?? 0) + 1);
  const counts = [...kinds]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([kind, count]) => `${count} ${kind}`);
  return [
    "conversations: " + (counts.length > 0 ? counts.join(", ") : "no in-progress items"),
    ...notes.map((note) => "note: " + note),
    action(found.decisions.join("; ") || "none"),
  ];
}
