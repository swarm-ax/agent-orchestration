import * as models from "../reviewer-selection/entry.ts";
import { noEscalation } from "./escalate-fallback.ts";
import { orchestratorStep } from "./escalate-orchestrator.ts";
import { modelRank, rankModels } from "./escalate-rank.ts";
import {
  offerContext,
  nextEffort,
  reviewStage,
  rungScore,
  stepTo,
  type Current,
  type Escalation,
  type EscalationHost,
  type Step,
} from "./escalate-step.ts";
import { catalogSkip, EFFORTS, quota, ratedEfforts, type Context, type Row } from "./rank.ts";
import { deferNow } from "./types.ts";
import type { RoutingEnv } from "./types.ts";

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

function currentEfforts(host: EscalationHost, call: Escalation, route: Current, context: Context) {
  const { resolve, emergency } = context;
  const {
    model,
    rung: { provider, model: mid },
  } = route;
  const pool = host.view.poolId(provider);
  if (pool !== provider) deferNow("escalation model route needs Python");
  const available = quota(context, `${provider}:${mid}`, model, () => undefined);
  // A suffix resolved by the catalog only names an eligible offer on a declared pool.
  const offered = resolve(mid, false, true)[0] !== undefined || (available?.pool.size ?? 0) > 0;
  const rated =
    available &&
    offered &&
    catalogSkip(model, false) === undefined &&
    reviewStage(host, call, model) !== undefined
      ? ratedEfforts(model, models.instanceBlocked(available.pool, emergency, mid, model, resolve))
      : [];
  return { available, rated };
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
  const { available, rated } = currentEfforts(host, call, route, context);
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
    ? orchestratorStep(host, call, route, pairs, env)
    : workerStep(host, call, route, pairs, env);
}
