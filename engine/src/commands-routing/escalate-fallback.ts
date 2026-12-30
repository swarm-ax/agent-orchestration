import { shellQuote } from "../commands-dispatch/pycompat.ts";
import * as models from "../reviewer-selection/entry.ts";
import { escalationCapacity } from "./escalate-policy.ts";
import { modelRank, rankModels, requireUtcNotes } from "./escalate-rank.ts";
import type { Current, Escalation, EscalationHost } from "./escalate-step.ts";
import { coordinatorApproval, escalationCoordinator } from "./ladder-coordinator.ts";
import { EFFORTS, noteLines, quota, ratedEfforts, type Context, type Scan } from "./rank.ts";
import { pacing } from "./reviewer-pacing.ts";
import { action, deferNow, finish, handled } from "./types.ts";
import type { RoutingEnv } from "./types.ts";

type Stage = (model: models.CatalogModel) => number | undefined;
export type Pace = { inPace: () => boolean; skipped: string[] };

/** `_in_pace_floor_exists`: an over-pace pool proposes no emergency while another pool is in pace. */
export function emergencyPace(
  host: EscalationHost,
  call: Escalation,
  context: Context,
  pairs: readonly string[],
  stage: Stage,
): Pace {
  const inPace = () =>
    rankModels(host, modelRank(call, context), pairs).rows.some((row) => {
      const { pool } = models.providerState(context.assets, row.provider, context.now);
      return (
        row.pace?.status === "ok" &&
        stage(row.model) !== undefined &&
        !models.truthy(pool.get("pay_per_use")) &&
        row.pace.read.aware === undefined &&
        (row.pace.read.valid || pool.get("manual_reset") === true)
      );
    });
  return { inPace, skipped: [] };
}

/** Whether an over-pace pool proposes nothing because another is in pace; notes it if so. */
function skipsOverPace(
  context: Context,
  pair: string,
  aware: { detail: string } | undefined,
  pace: Pace,
) {
  if (aware === undefined || !pace.inPace()) return false;
  const provider = pair.slice(0, pair.indexOf(":"));
  const reading = aware.detail.split(", margin ")[0] ?? "";
  pace.skipped.push(
    `skipped emergency proposal on over-pace pool ${provider} (${reading}; in-pace candidate meets floor ${context.floor})`,
  );
  return true;
}

/** Find the first eligible emergency rung. */
export function emergencyProposal(
  context: Context,
  route: Current,
  pair: string,
  score: number,
  stage: Stage,
  pace: Pace,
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
  const { aware } = pacing(
    pool,
    usable.group,
    context.now,
    { highRisk: false, policy: "normal", spends: true },
    context.assets,
  );
  if (skipsOverPace(context, pair, aware, pace)) return undefined;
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
  scan: Scan & { advice?: string[] },
  score: number | undefined,
  stage: Stage,
  env: RoutingEnv,
  options: { notes?: string[]; emergency?: () => Proposal | undefined; pace?: Pace } = {},
): never {
  requireUtcNotes(host, scan.notes);
  const capacity = escalationCapacity(host, pairs);
  const lines = noteLines(
    scan.notes.filter(([pair, reason]) => !`${pair}: ${reason}`.includes("capacity backoff (")),
    [...(options.notes ?? []), ...(scan.advice ?? [])].filter(
      (note) => !note.includes("capacity backoff ("),
    ),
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
  const pace = options.pace ?? emergencyPace(host, call, context, pairs, stage);
  const proposal = options.emergency
    ? options.emergency()
    : findEmergency(context, route, pairs, score, stage, pace);
  if (proposal) return emergencyAnswer(host, env, proposal, lines);
  if (!host.journal.verify()) deferNow("escalation inputs changed");
  const keep = action(`no non-emergency escalation; keep ${route.label}`);
  return finish(handled(2, [...lines, ...noteLines([], pace.skipped), keep]));
}

type Proposal = NonNullable<ReturnType<typeof emergencyProposal>>;

export function findEmergency(
  context: Context,
  route: Current,
  pairs: readonly string[],
  score: number,
  stage: Stage,
  pace: Pace,
): Proposal | undefined {
  for (const pair of pairs) {
    const proposal = emergencyProposal(context, route, pair, score, stage, pace);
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
