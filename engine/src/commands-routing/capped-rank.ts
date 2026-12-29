// The rankings of a `select` that writes no receipt, within the instance limits.
import { instanceCaps, queueAction, requireFreeInstances, withinCaps } from "./instance-caps.ts";
import { rankCappedLadder, type Ladder } from "./ladder-rank.ts";
import { rankReviewer, type RankCall } from "./reviewer-rank.ts";
import type { SelectHost } from "./select-host.ts";
import { rankTracked } from "./tracked-rank.ts";
import type { RoutingEnv, SelectContext } from "./types.ts";

/** A queue answer has no gate to record, as the call names no item. */
type Answer = { queued: boolean; notes: string[]; action: string };

export function rankUntracked(
  call: RankCall,
  role: string,
  host: SelectHost,
  context: SelectContext,
  env: RoutingEnv,
): Answer {
  const caps = instanceCaps(host, { role }, env);
  const within = (available: readonly string[], empty?: () => void): RankCall => ({
    ...call,
    available,
    capsCounted: true,
    // Natively a union of the two function types loses its type.
    onEmpty: (offers) => {
      if (empty === undefined) call.onEmpty?.(offers);
      else empty();
    },
  });
  const { pick, queue } = withinCaps(
    caps,
    call.available,
    (pairs, empty) =>
      role === "reviewer"
        ? rankReviewer({ ...within(pairs, empty), reserveStages: [1, 2, 3] }, host)
        : rankTracked(within(pairs, empty), host, context.harness),
    ({ rung, candidates, stage }) => ({ rungs: [rung, ...candidates], stage }),
  );
  if (queue !== undefined)
    return { queued: true, notes: [], action: queueAction(caps, queue, "", context, env) };
  return { queued: false, notes: pick.notes, action: pick.action };
}

export function rankUntrackedLadder(
  given: Ladder,
  host: SelectHost,
  context: SelectContext,
  env: RoutingEnv,
  select: Parameters<typeof rankCappedLadder>[5],
): Answer {
  const caps = instanceCaps(host, { role: "orchestrator" }, env);
  const { pick, queue } = rankCappedLadder(given, env, context.harness, host, caps, select);
  if (queue !== undefined)
    return { queued: true, notes: [], action: queueAction(caps, queue, "", context, env) };
  return { queued: false, notes: pick.lines, action: pick.act };
}

/** `rankTracked` for a query, which cannot record the queue of a full instance; `call` counts caps. */
export function rankQuery(
  call: RankCall,
  ref: string,
  host: SelectHost,
  harness: string,
  env: RoutingEnv,
): ReturnType<typeof rankTracked> {
  requireFreeInstances(host, { role: "implementer", ref }, env);
  return rankTracked(call, host, harness);
}
