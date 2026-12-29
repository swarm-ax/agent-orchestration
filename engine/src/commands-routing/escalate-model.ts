import * as models from "../reviewer-selection/entry.ts";
import { noEscalation } from "./escalate-fallback.ts";
import {
  offerContext,
  orchestratorEffortStep,
  requireDefaultTier,
  reviewStage,
  rungScore,
  shown,
  type Current,
  type Escalation,
  type EscalationHost,
  type Step,
} from "./escalate-step.ts";
import {
  before,
  catalogSkip,
  COSTS,
  EFFORTS,
  quota,
  precedence,
  rank,
  ratedEfforts,
  type Context,
  type Row,
} from "./rank.ts";
import { supersede } from "./reviewer-identity.ts";
import { pacing } from "./reviewer-pacing.ts";
import { deferNow } from "./types.ts";
import type { RoutingEnv } from "./types.ts";

function modelRank(call: Escalation, context: Context): Context {
  const paced = context.floor >= Number(models.tierFloors(context.assets).get("T3"));
  const highRisk = call.risk === "high" || call.complexity === "frontier";
  const task = { ...context, paced };
  return {
    ...task,
    orderKey: ({ pool, group, state }, model, best, policy) => {
      requireDefaultTier(task.assets, pool);
      const read = pacing(pool, group, task.now, { highRisk, policy, spends: true }, task.assets);
      if (read.aware || (paced && read.flat) || read.surplus || (read.applied && read.penalty))
        deferNow("escalation quota pacing needs Python");
      const cost = COSTS.indexOf(model.get("cost") as string);
      return precedence(task, model, pool, {
        group,
        policy,
        state,
        nearFloor: best.top < task.floor + 3,
        cost,
        best,
      });
    },
  };
}

function stepTo(
  host: EscalationHost,
  pair: string,
  model: models.CatalogModel,
  effort: string,
): Step {
  const cut = pair.indexOf(":");
  const provider = pair.slice(0, cut);
  if (model.get("id") !== pair.slice(cut + 1)) deferNow("escalation model route needs Python");
  const { assets } = host.view;
  const { pool } = models.providerState(assets, provider, host.now);
  requireDefaultTier(assets, pool);
  return { to: shown(pair, effort), score: rungScore(model, effort).raw, pool: provider };
}

function nextEffort(
  rated: Row["rated"],
  at: number,
  floor: number,
  score: number | undefined,
): string | undefined {
  return rated.find(
    ([effort, value]) =>
      EFFORTS.indexOf(effort) >= at && value >= floor && (score === undefined || value > score),
  )?.[0];
}

function selectModel(
  rows: readonly Row[],
  preferenceOf: (row: Row) => number,
  score: number,
  belowFloor = false,
): { row: Row; effort: string } | undefined {
  for (const stage of [1, 2]) {
    for (const row of rows) {
      if (preferenceOf(row) !== stage) continue;
      const start = belowFloor ? 0 : EFFORTS.indexOf(row.effort);
      const effort = nextEffort(row.rated, start, -Infinity, score);
      if (effort !== undefined) return { row, effort };
    }
  }
  return undefined;
}

function rankModels(host: EscalationHost, context: Context, pairs: readonly string[]) {
  return rank(context, pairs, (rows) => {
    supersede(host.catalog, rows);
    rows.sort((a, b) => {
      const score = context.top === true ? (b.key[11] ?? 0) - (a.key[11] ?? 0) : 0;
      return score || before(a.key, b.key);
    });
  });
}

function workerStep(
  host: EscalationHost,
  call: Escalation,
  route: Current,
  pairs: readonly string[],
  env: RoutingEnv,
): Step {
  const context = offerContext(host, call);
  const { resolve, emergency, floor } = context;
  const { model, pair, rung } = route;
  const { provider, model: mid, effort } = rung;
  const score = rungScore(model, effort).value;
  const reviewer = call.role === "reviewer";
  const available = quota(context, pair, model, () => undefined);
  const rated =
    available &&
    catalogSkip(model, false) === undefined &&
    reviewStage(host, call, model) !== undefined
      ? ratedEfforts(model, models.instanceBlocked(available.pool, emergency, mid, model, resolve))
      : [];
  const start = EFFORTS.indexOf(effort) + 1;
  const higher = nextEffort(rated, start, floor, score);
  if (higher !== undefined) return stepTo(host, pair, model, higher);

  if (
    pairs.some((offer) => {
      const split = offer.indexOf(":");
      const name = offer.slice(0, split);
      return host.view.poolId(name) !== name || offer.slice(split + 1).startsWith(" ");
    })
  )
    deferNow("escalation model route needs Python");

  const ranking = modelRank(call, context);
  const scan = rankModels(host, ranking, pairs);
  const sameProvider = (row: Row) => models.norm(row.provider) === models.norm(provider);
  const independent = (candidate: models.CatalogModel) => reviewStage(host, call, candidate);
  const stage = (row: Row) => (reviewer ? independent(row.model) : sameProvider(row) ? 1 : 2);
  const keep = (row: Row) =>
    !(sameProvider(row) && row.id === model.get("id")) && stage(row) !== undefined;
  const meet = scan.rows.filter(keep);
  const preferred = (row: Row) => stage(row) ?? 0;
  const hit = score === undefined ? undefined : selectModel(meet, preferred, score);
  if (hit) return stepTo(host, hit.row.pair, hit.row.model, hit.effort);

  if (reviewer && meet.length === 0) {
    const constrained =
      available !== undefined &&
      (available.pool.has("efforts") ||
        models.effortsEntry(available.pool, mid, model, resolve) !== undefined);
    const excludedFromDiscovery =
      constrained &&
      floor > 0 &&
      !rated.some(([, value]) => value >= floor) &&
      ratedEfforts(model, emergency).some(([, value]) => value >= floor);
    const fallback = excludedFromDiscovery ? undefined : nextEffort(rated, start, 0, score);
    if (fallback !== undefined) return stepTo(host, pair, model, fallback);
    if (score !== undefined) {
      const below = rankModels(
        host,
        { ...ranking, floor: 0, taskFloor: floor, top: true },
        pairs,
      ).rows;
      const next = selectModel(below.filter(keep), preferred, score, true);
      if (next) return stepTo(host, next.row.pair, next.row.model, next.effort);
    }
  }
  return noEscalation(host, call, route, context, pairs, scan, score, independent, env);
}

export function effortStep(
  host: EscalationHost,
  call: Escalation,
  route: Current,
  pairs: readonly string[],
  env: RoutingEnv,
): Step {
  return call.role === "orchestrator"
    ? orchestratorEffortStep(host, call, route)
    : workerStep(host, call, route, pairs, env);
}
