import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { preference } from "../core/assets.ts";
import { HANDBACK_OUTCOMES } from "../outcomes/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { escalationCapacity } from "./escalate-policy.ts";
import type { Current, Escalation, EscalationHost } from "./escalate-step.ts";
import { coordinatorApproval, escalationCoordinator } from "./ladder-coordinator.ts";
import { EFFORTS, noteLines, quota, ratedEfforts, type Context, type Scan } from "./rank.ts";
import { pacing } from "./reviewer-pacing.ts";
import { action, deferNow, finish, handled } from "./types.ts";
import type { RoutingEnv } from "./types.ts";

/** Find the first eligible emergency rung; leave pace-sensitive proposals to Python. */
export function emergencyProposal(
  context: Context,
  route: Current,
  pair: string,
  score: number,
  stage: (model: models.CatalogModel) => number | undefined,
  fixedEffort?: string,
): { rung: string; grant: string } | undefined {
  const mid = pair.slice(pair.indexOf(":") + 1);
  const [model] = context.resolve(mid, true, true);
  if (!model || model.get("id") !== mid) deferNow("emergency offer resolution needs Python");
  if (
    stage(model) === undefined ||
    (context.ladderCap !== undefined && model.get("coordinator") === true)
  )
    return undefined;
  const usable = quota(context, pair, model, () => undefined);
  if (!usable) return undefined;
  const gated = model.get("cost") === "emergency";
  const sameModel = model.get("id") === route.model.get("id");
  const { pool } = usable;
  const blocked = models.instanceBlocked(pool, new Set(), mid, model, context.resolve);
  const unrated =
    context.ladderCap === undefined &&
    gated &&
    !sameModel &&
    !models.truthy(model.get("scores")) &&
    !pool.has("efforts") &&
    (!pool.has("model_efforts") || pool.get("model_efforts") instanceof Map) &&
    models.effortsEntry(pool, mid, model, context.resolve) === undefined;
  const effort = unrated
    ? "<effort>"
    : ratedEfforts(model, blocked, context.ladderCap).find(
        ([candidate, value]) =>
          (fixedEffort === undefined || fixedEffort === candidate) &&
          (gated || context.emergency.has(candidate)) &&
          value > score &&
          value >= context.floor &&
          (!sameModel || EFFORTS.indexOf(candidate) > EFFORTS.indexOf(route.rung.effort)),
      )?.[0];
  if (effort === undefined) return undefined;
  const pace = pacing(
    pool,
    usable.group,
    context.now,
    { highRisk: false, policy: "normal", spends: true },
    context.assets,
  );
  if (pace.aware) deferNow("emergency escalation pacing needs Python");
  const id = model.get("id");
  if (typeof id !== "string") deferNow("emergency model ID needs Python");
  return { rung: `${pair}@${effort}`, grant: gated ? id : `${id}@${effort}` };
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
  env: RoutingEnv,
  options: { notes?: string[]; emergency?: () => Proposal | undefined } = {},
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
  const lines = noteLines(
    scan.notes.filter(([pair, reason]) => !`${pair}: ${reason}`.includes("capacity backoff (")),
    options.notes?.filter((note) => !note.includes("capacity backoff (")),
  );
  if (capacity.size > 0) {
    if (!host.journal.verify()) deferNow("escalation inputs changed");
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
  if (score === undefined) {
    const target = escalationCoordinator(host, env);
    const prompt =
      target !== undefined
        ? coordinatorApproval(
            target,
            `resolve unrated rung ${route.label}`,
            "move to the next item",
          )
        : `ask the user once (current rung ${route.label} has no rated score, so no higher rung can be proven); once approved, rerun this escalate with --approved --to <P:M@E>`;
    if (!host.journal.verify()) deferNow("escalation inputs changed");
    return finish(handled(3, [...lines, action(prompt)]));
  }
  const proposal = options.emergency
    ? options.emergency()
    : findEmergency(context, route, pairs, score, stage);
  if (proposal) return emergencyAnswer(host, env, proposal, lines);
  if (!host.journal.verify()) deferNow("escalation inputs changed");
  return finish(handled(2, [...lines, action(`no non-emergency escalation; keep ${route.label}`)]));
}

type Proposal = NonNullable<ReturnType<typeof emergencyProposal>>;

export function findEmergency(
  context: Context,
  route: Current,
  pairs: readonly string[],
  score: number,
  stage: (model: models.CatalogModel) => number | undefined,
): Proposal | undefined {
  for (const pair of pairs) {
    const proposal = emergencyProposal(context, route, pair, score, stage);
    if (proposal) return proposal;
  }
  return undefined;
}

export function emergencyAnswer(
  host: EscalationHost,
  env: RoutingEnv,
  proposal: Proposal,
  lines: string[] = [],
): never {
  const target = escalationCoordinator(host, env);
  const { rung, grant } = proposal;
  const prompt =
    target !== undefined
      ? coordinatorApproval(
          target,
          `approve emergency ${rung}`,
          "highest tier active grants allow",
        ) + `; after approval rerun escalate --approved --to ${shellQuote(rung)}`
      : `ask the user once (only emergency models or efforts are higher: ${rung}); once approved, ensure preferences.approved_emergency includes an active grant for ${grant}, rerun this escalate with --approved --to ${shellQuote(rung)}, then verify the switch with dispatch-check --selection using the printed ID`;
  if (!host.journal.verify()) deferNow("escalation inputs changed");
  return finish(handled(3, [...lines, action(prompt)]));
}
