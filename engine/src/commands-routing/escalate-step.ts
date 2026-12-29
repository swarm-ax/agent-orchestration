import { PyFloat } from "../commands/landing/forge/py-json.ts";
import { preference } from "../core/assets.ts";
import { strip, type YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import type { Rung } from "./inputs.ts";
import {
  before,
  COSTS,
  EFFORTS,
  precedence,
  rank,
  type Context,
  type quota,
  type Row,
  type Scan,
} from "./rank.ts";
import { stageOf, supersede } from "./reviewer-identity.ts";
import { pacing } from "./reviewer-pacing.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

export type Escalation = {
  role: string;
  ref: string;
  cause: string;
  complexity: string;
  risk: string;
  coordination: string;
  implementer: string;
  findings: number | undefined;
  current: Rung;
  approved: boolean;
  toRaw: string;
  to: Rung | undefined;
};

/** The host, with its pools as Python resolves aliases and lays the live cooldowns on them. */
export type EscalationHost = SelectHost & { view: Pick<models.View, "assets" | "poolId"> };

const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];

function taskFloor(call: Escalation, host: SelectHost): number {
  const index = COMPLEXITY.indexOf(call.complexity);
  const extra = call.risk === "high" ? 1 : 0;
  const tier =
    call.role === "orchestrator"
      ? `T${Number(call.coordination) + 1}`
      : `T${Math.min(4, index + 1 + extra * (call.role === "reviewer" ? 2 : 1))}`;
  const floor = models.tierFloors(host.assets).get(tier);
  return typeof floor === "number" ? floor : deferNow("escalation tier floor");
}

type Shown = { rung: string; label: string };

export function shown(pair: string, effort: string): Shown {
  const at = pair.indexOf(":");
  const provider = pair.slice(0, at);
  const model = pair.slice(at + 1);
  const separator = provider.includes("/") || model.includes(":") ? ":" : "/";
  return { rung: `${pair}@${effort}`, label: `${provider}${separator}${model} @ ${effort}` };
}

export type Current = { rung: Rung; pair: string; label: string; model: models.CatalogModel };

/** The offer `--current` names, spelled as the catalog and the discovery list both spell it. */
export function currentRoute(
  host: EscalationHost,
  { current }: Escalation,
  pairs: readonly string[],
): Current {
  const { provider, model: mid, effort } = current;
  const { resolve } = host;
  const { poolId } = host.view;
  const pair = `${provider}:${mid}`;
  const [model] = resolve(mid, false, true);
  if (
    !model ||
    model.get("id") !== mid ||
    !pairs.includes(pair) ||
    poolId(provider) !== provider ||
    pairs.some(
      (candidate) =>
        candidate !== pair &&
        poolId(candidate.split(":")[0] ?? "") === poolId(provider) &&
        resolve(candidate.slice(candidate.indexOf(":") + 1), true, true)[0] === model,
    )
  )
    deferNow("escalation model route needs Python");
  return { rung: current, pair, label: shown(pair, effort).label, model };
}

/** 1 or 2 where Python calls a reviewer `independent`: another family, or another model of it.
 * Any model may take another role. */
export function reviewStage(
  host: EscalationHost,
  call: Escalation,
  model: models.CatalogModel,
): 1 | 2 | undefined {
  if (call.role !== "reviewer") return 1;
  const author = models.resolveImplementer(host.catalog, call.implementer);
  if (author === undefined) return deferNow("the implementer needs Python");
  const stage = stageOf(author, model);
  return stage === 3 ? undefined : stage;
}

type Score = { value?: number; raw: unknown };

/** `_rung_score`, with the number type Python prints and records; null for an unrated rung. */
export function rungScore(model: models.CatalogModel, effort: string): Score {
  const scores = model.get("scores");
  const value = scores instanceof Map ? scores.get(effort) : undefined;
  if (!(scores instanceof Map) || typeof value !== "number") return { raw: null };
  const raw = models.catalogScalar(scores, effort, value);
  return { value, raw: Number.isInteger(value) ? raw : new PyFloat(value) };
}

/** What Python's offer filters read, for the call's own floor. */
export function offerContext(host: EscalationHost, call: Escalation): Parameters<typeof quota>[0] {
  const { catalog, resolve, now } = host;
  const { assets } = host.view;
  const avoid = models.avoidMatch(assets, resolve);
  const emergency = models.emergencyEfforts(catalog);
  return { assets, now, resolve, floor: taskFloor(call, host), emergency, avoid, paced: false };
}

/** `_service_tier` is `default` unless the pool asks for a faster tier a grant could open. */
export function requireDefaultTier(assets: YamlMap, pool: YamlMap): void {
  const tier = pool.get("service_tier") ?? "default";
  const ungranted = !models.truthy(preference(assets, "approved_fast"));
  if (tier !== "default" && !(tier === "fast-when-approved" && ungranted))
    deferNow("escalation offer needs a service tier");
}

/** `cross`: an approved switch of the orchestrator's provider waits for a phase boundary. */
export type Step = { to: Shown; score: unknown; pool: string; cross?: string };

export function modelRank(call: Escalation, context: Context): Context {
  const paced = context.floor >= Number(models.tierFloors(context.assets).get("T3"));
  const highRisk =
    call.risk === "high" ||
    call.complexity === "frontier" ||
    (call.role === "orchestrator" &&
      (call.complexity === "" || call.risk === "") &&
      context.floor === models.tierFloors(context.assets).get("T4"));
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

export function stepTo(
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

export function nextEffort(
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

export function rankModels(host: EscalationHost, context: Context, pairs: readonly string[]): Scan {
  return rank(context, pairs, (rows) => {
    supersede(host.catalog, rows);
    rows.sort((a, b) => {
      const score = context.top === true ? (b.key[11] ?? 0) - (a.key[11] ?? 0) : 0;
      return score || before(a.key, b.key);
    });
  });
}

/** The exact route, or the one offer of that catalog model in the provider. */
export function matchOffer(
  pairs: readonly string[],
  lookup: models.Resolve,
  rung: Rung,
): { pair?: string | undefined; ambiguous: boolean } {
  const offers = new Map<string, string>();
  for (const pair of pairs) {
    const cut = pair.indexOf(":");
    const advertised = pair.slice(0, cut);
    if (advertised.toLowerCase() !== rung.provider.toLowerCase()) continue;
    const raw = strip(pair.slice(cut + 1));
    if (advertised === rung.provider || !offers.has(raw)) offers.set(raw, pair);
  }
  if (offers.has(rung.model)) return { pair: offers.get(rung.model), ambiguous: false };
  const [model, ambiguous] = lookup(rung.model, false, true);
  if (model === undefined) return { ambiguous };
  const [first, ...more] = [...offers].filter(([raw]) => lookup(raw, true, true)[0] === model);
  return { pair: more.length > 0 ? undefined : first?.[1], ambiguous: more.length > 0 };
}
