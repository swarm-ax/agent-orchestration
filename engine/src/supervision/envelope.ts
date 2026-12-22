// Informational envelopes for the local tick (W2-23 item 17): a `WakeupEvent` addressed to the
// owning coordinator that asks for no reply and no work. One envelope per owner, only for the
// blocks this tick claimed, so a crossing is announced once a day and quiet ticks send nothing.
import { createHash } from "node:crypto";

import type { WakeupEvent } from "../wakeup/entry.ts";
import { blockDecisions } from "./evaluate.ts";
import type { Evaluation, Observation, SelectedBlock } from "./model.ts";

export interface SupervisionEnvelope extends WakeupEvent {
  readonly kind: "status";
  readonly source: "supervision-tick";
  /** The plan's Owner thread; null for plans without one (see `plans`). */
  readonly recipient: string | null;
  readonly plans: readonly string[];
  readonly crossings: readonly Observation[];
  /** The owner's part of the `action:` line, for the coordinator's next turn. */
  readonly action: string;
  readonly requiresResponse: false;
  readonly requestsWork: false;
}

export function envelopes(
  evaluation: Evaluation,
  day: string,
  atMs: number,
): SupervisionEnvelope[] {
  const owners = new Map<string | null, SelectedBlock[]>();
  for (const block of evaluation.selected) {
    owners.set(block.owner, [...(owners.get(block.owner) ?? []), block]);
  }
  return [...owners].map(([recipient, blocks]): SupervisionEnvelope => {
    const crossings = blocks.flatMap((block) => block.assignments);
    const plans = [...new Set(crossings.map((row) => row.plan))];
    const digest = createHash("sha256")
      .update(JSON.stringify([recipient, day, blocks.map((block) => block.key)]))
      .digest("hex");
    return {
      id: `supervision:${digest.slice(0, 16)}`,
      kind: "status",
      source: "supervision-tick",
      summary: `${crossings.length} supervision crossing(s) in ${plans.join(", ")}`,
      atMs,
      recipient,
      plans,
      crossings,
      action: blockDecisions(blocks, recipient).join("; "),
      requiresResponse: false,
      requestsWork: false,
    };
  });
}
