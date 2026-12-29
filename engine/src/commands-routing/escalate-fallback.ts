import { preference } from "../core/assets.ts";
import { HANDBACK_OUTCOMES } from "../outcomes/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { capacityLines, escalationCapacity } from "./escalate-policy.ts";
import type { Current, Escalation, EscalationHost } from "./escalate-step.ts";
import { EFFORTS, noteLines, quota, ratedEfforts, type Context, type Scan } from "./rank.ts";
import { action, deferNow, finish, handled } from "./types.ts";

/** A positive check hands emergency proposals and their pacing notes to Python. */
function emergencyPossible(
  context: Context,
  route: Current,
  pair: string,
  score: number,
  stage: (model: models.CatalogModel) => number | undefined,
): boolean {
  const mid = pair.slice(pair.indexOf(":") + 1);
  const [model] = context.resolve(mid, true, true);
  if (!model || stage(model) === undefined) return false;
  const usable = quota(context, pair, model, () => undefined);
  if (!usable) return false;
  const gated = model.get("cost") === "emergency";
  const sameModel = model.get("id") === route.model.get("id");
  const { pool } = usable;
  const blocked = models.instanceBlocked(pool, new Set(), mid, model, context.resolve);
  if (gated && !sameModel && !models.truthy(model.get("scores"))) {
    return (
      !pool.has("efforts") && models.effortsEntry(pool, mid, model, context.resolve) === undefined
    );
  }
  return ratedEfforts(model, blocked).some(
    ([effort, value]) =>
      (gated || context.emergency.has(effort)) &&
      value > score &&
      value >= context.floor &&
      (!sameModel || EFFORTS.indexOf(effort) > EFFORTS.indexOf(route.rung.effort)),
  );
}

export function noEscalation(
  host: EscalationHost,
  call: Escalation,
  route: Current,
  context: Context,
  pairs: readonly string[],
  scan: Scan,
  score: number | undefined,
  stage: (model: models.CatalogModel) => number | undefined,
): never {
  // The hosted history may already have produced a status advisory.
  if (
    call.role === "implementer" &&
    call.cause === "status" &&
    preference(host.assets, "select.early_handback_limit") !== 0 &&
    host.rows.some((row) => row.event === "complete" && HANDBACK_OUTCOMES.includes(row.outcome))
  )
    deferNow("a status advisory needs Python");
  if (scan.notes.some(([, reason]) => reason.startsWith("model individually exhausted")))
    deferNow("a model lock note needs Python");
  const capacity = escalationCapacity(host, pairs);
  const lines = [
    ...capacityLines(capacity, host.now),
    ...noteLines(
      scan.notes.filter(([pair, reason]) => !`${pair}: ${reason}`.includes("capacity backoff (")),
    ),
  ];
  if (!host.journal.verify()) deferNow("escalation inputs changed");
  if (capacity.size > 0) {
    const end = Math.min(...capacity.values());
    const stamp = `${new Date(end).toISOString().slice(0, 19)}+00:00`;
    const minutes = Math.floor((Math.floor((end - host.now.ms) / 1000) + 59) / 60);
    return finish(
      handled(3, [
        ...lines,
        action(
          `wait for capacity backoff until ${stamp} (${minutes}m remaining), then rerun escalate`,
        ),
      ]),
    );
  }
  if (score === undefined) return deferNow("the next model needs Python: unrated current rung");
  if (pairs.some((pair) => emergencyPossible(context, route, pair, score, stage)))
    return deferNow("emergency escalation needs Python");
  return finish(handled(2, [...lines, action(`no non-emergency escalation; keep ${route.label}`)]));
}
