// `_usable_review_models` (orch_dispatch_reviewer.py) and the offer eligibility it reads from
// `_candidate_offers` / `_eligible_offer` (orch_dispatch_candidates.py): the catalog model of every
// offered `provider:model` pair that may review, in offer order. Pacing, service tiers and reset
// times only describe an offer, so they are not computed. Emergency approvals, fast service tiers and
// a pool the harness view would alias or reject raise Defer, so Python decides them.
import { preference } from "../core/assets.ts";
import type { YamlMap } from "../core/yaml.ts";
import type { Catalog, CatalogModel } from "./catalog.ts";
import { truthy } from "./catalog.ts";
import { hasEffort, instanceBlocked } from "./efforts.ts";
import { checkView } from "./exposed.ts";
import { emergencyEfforts, tierFloors } from "./floors.ts";
import { modelGroup, modelPolicy, avoidMatch } from "./policy.ts";
import { modelLock, providerState, scopeState } from "./quota.ts";
import type { Now } from "./quota.ts";
import type { Resolve } from "./resolve.ts";
import { resolver } from "./resolve.ts";
import { Defer } from "./text.ts";

type Context = {
  readonly catalog: Catalog;
  readonly assets: YamlMap;
  readonly now: Now;
  readonly resolve: Resolve;
  readonly emergency: ReadonlySet<string | null>;
  readonly avoid: ReturnType<typeof avoidMatch>;
};

/** `_emergency_access` without approvals: whether the model is eligible, else the efforts held back. */
function emergencyAllowed(model: CatalogModel): boolean {
  return model.get("cost") !== "emergency";
}

/** `_resolve_offer_model(resolve, mid, pool)`: a suffix-only match needs a configured pool. */
export function offerModel(resolve: Resolve, mid: string, pool: YamlMap): CatalogModel | undefined {
  const [model] = resolve(mid, true, true);
  const suffixOnly = model !== undefined && resolve(mid, false, true)[0] === undefined;
  return suffixOnly && pool.size === 0 ? undefined : model;
}

/** The eligible model of one offer and the efforts its pool holds back, else undefined. */
function eligible(
  context: Context,
  pair: string,
): { model: CatalogModel; blocked: Set<string | null> } | undefined {
  const colon = pair.indexOf(":");
  const provider = colon < 0 ? pair : pair.slice(0, colon);
  const mid = colon < 0 ? "" : pair.slice(colon + 1);
  const { pool, status } = providerState(context.assets, provider, context.now);
  const model = offerModel(context.resolve, mid, pool);
  const policy = modelPolicy(pool, mid, model, undefined, context.avoid);
  if (truthy(pool.get("pay_per_use")) || policy === "avoid" || status === "exhausted")
    return undefined;
  const group = modelGroup(pool, mid, model);
  if (group !== undefined) {
    if (scopeState(group, context.now).status === "exhausted") return undefined;
    const lock = modelLock(group, mid, model, context.now);
    if (lock !== undefined && !lock.expired) return undefined;
  }
  if (model === undefined || !emergencyAllowed(model)) return undefined;
  if (model.get("coordinator") === true || model.get("rating") === "unrated") return undefined;
  const fast = pool.get("service_tier");
  if (fast === "fast" || fast === "fast-when-approved")
    throw new Defer("reviewer selection: a fast service tier needs the tier approvals");
  return { model, blocked: instanceBlocked(pool, context.emergency, mid, model, context.resolve) };
}

/** `_candidate_offers(..., floor=, pick_top=, exclude_coordinator=True)`: the models offered with an effort. */
function candidateModels(
  context: Context,
  available: readonly string[],
  floor: number,
): CatalogModel[] {
  const models: CatalogModel[] = [];
  for (const pair of available) {
    if (typeof pair !== "string") throw new Defer("reviewer selection: an offer is not a string");
    const offer = eligible(context, pair);
    if (offer === undefined) continue;
    if (hasEffort(offer.model, floor, offer.blocked)) models.push(offer.model);
  }
  return models;
}

/** `_usable_review_models(catalog, assets, available, now, floor=)`; undefined without offers. */
export function usableModels(
  catalog: Catalog,
  assets: YamlMap,
  available: readonly string[] | undefined,
  now: Now,
  floor = 0,
): readonly CatalogModel[] | undefined {
  checkView(assets);
  if (available === undefined) return undefined;
  // Python compares the T3 floor with the clock of an over-pace pool, which fails for a non-number.
  if (typeof tierFloors(assets).get("T3") !== "number")
    throw new Defer("reviewer selection: the T3 tier floor is not a number");
  const approvals = preference(assets, "approved_emergency");
  if (Array.isArray(approvals) && approvals.length > 0)
    throw new Defer("reviewer selection: emergency approvals need the approval records");
  const resolve = resolver(catalog);
  const context: Context = {
    catalog,
    assets,
    now,
    resolve,
    emergency: emergencyEfforts(catalog),
    avoid: avoidMatch(assets, resolve),
  };
  const models = candidateModels(context, available, floor);
  if (models.length === 0 && preference(assets, "below_tier") === "proceed")
    return candidateModels(context, available, 0);
  return models;
}
