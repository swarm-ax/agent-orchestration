import { PyFloat } from "../commands/landing/forge/py-json.ts";
import { preference } from "../core/assets.ts";
import type { YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import type { Rung } from "./inputs.ts";
import { TIERS } from "./ladder.ts";
import { bestEffort, catalogSkip, EFFORTS, quota } from "./rank.ts";
import { stageOf } from "./reviewer-identity.ts";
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
      ? (TIERS[Number(call.coordination)] ?? "")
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
export function orchestratorEffortStep(
  host: EscalationHost,
  call: Escalation,
  route: Current,
): Step {
  const { pair, model } = route;
  const { provider, model: mid, effort } = call.current;
  if (catalogSkip(model, true) !== undefined) deferNow("escalation model route needs Python");
  const context = offerContext(host, call);
  const { assets, floor, emergency, resolve } = context;
  const usable = quota(context, pair, model, () => undefined);
  if (!usable) return deferNow("the next model needs Python");
  if (usable.pool.get("id") !== provider) deferNow("escalation pool needs Python");
  requireDefaultTier(assets, usable.pool);
  const blocked = models.instanceBlocked(usable.pool, emergency, mid, model, resolve);
  const rated = bestEffort(model, blocked, floor, "high");
  const score = rungScore(model, effort).value;
  const step =
    typeof rated === "string" || score === undefined
      ? undefined
      : rated.rated.find(
          ([next, value]) =>
            EFFORTS.indexOf(next) > EFFORTS.indexOf(effort) && value >= floor && value > score,
        );
  if (!step) deferNow("the next model or unrated rung needs Python");
  return { to: shown(pair, step[0]), score: rungScore(model, step[0]).raw, pool: provider };
}
