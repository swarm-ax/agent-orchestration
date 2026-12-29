import { overPace } from "../commands-routing/reviewer-pacing.ts";
// `_usable_review_models` (orch_dispatch_reviewer.py) and the offer eligibility it reads from
// `_candidate_offers` / `_eligible_offer` (orch_dispatch_candidates.py): the catalog model of every
// offered `provider:model` pair that may review, in offer order. Pacing matters here only when
// Python compares a configured tier threshold for an eligible offer.
import { preference, type YamlMap, type YamlValue } from "../core/entry.ts";
import { truthy, type Catalog, type CatalogModel } from "./catalog.ts";
import { hasEffort, instanceBlocked } from "./efforts.ts";
import { standingEmergencyAccess } from "./emergency-grants.ts";
import { floorNumber, tierFloors } from "./floors.ts";
import { modelGroup, modelPolicy, avoidMatch } from "./policy.ts";
import { checkedView, offerText } from "./provider-view.ts";
import { modelLock, providerState, scopeState, type Now } from "./quota.ts";
import { resolver, type Resolve } from "./resolve.ts";

type Context = {
  readonly catalog: Catalog;
  readonly assets: YamlMap;
  readonly now: Now;
  readonly resolve: Resolve;
  readonly access: ReturnType<typeof standingEmergencyAccess>;
  readonly canonical: (provider: string) => string;
  readonly avoid: ReturnType<typeof avoidMatch>;
};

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
):
  | { model: CatalogModel; pool: YamlMap; group: YamlMap | undefined; blocked: Set<string | null> }
  | undefined {
  const colon = pair.indexOf(":");
  const provider = colon < 0 ? pair : pair.slice(0, colon);
  const mid = colon < 0 ? "" : pair.slice(colon + 1);
  const { pool, status } = providerState(context.assets, context.canonical(provider), context.now);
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
  if (model === undefined) return undefined;
  const access = context.access(model, provider, context.canonical);
  if (!access.allowed || model.get("coordinator") === true || model.get("rating") === "unrated")
    return undefined;
  return {
    model,
    pool,
    group,
    blocked: instanceBlocked(pool, access.blocked, mid, model, context.resolve),
  };
}

/** `_candidate_offers(..., floor=, pick_top=, exclude_coordinator=True)`: the models offered with an effort. */
function candidateModels(
  context: Context,
  available: readonly string[],
  floor: YamlValue,
  tiers: YamlMap,
): CatalogModel[] {
  const models: CatalogModel[] = [];
  for (const pair of available) {
    const offer = eligible(context, offerText(pair));
    if (offer === undefined) continue;
    if (!hasEffort(offer.model, floor, offer.blocked)) continue;
    const t3 = tiers.get("T3");
    if (
      typeof t3 !== "number" &&
      typeof t3 !== "boolean" &&
      overPace(offer.pool, offer.group, context.now)
    )
      floorNumber(tiers, "T3");
    models.push(offer.model);
  }
  return models;
}

/** `_usable_review_models(catalog, assets, available, now, floor=)`; undefined without offers. */
export function usableModels(
  catalog: Catalog,
  input: YamlMap,
  available: readonly string[] | undefined,
  now: Now,
  floor: YamlValue = 0,
  // A caller that stripped provider aliases must retain their lookup for wildcard grants.
  poolId?: Context["canonical"],
): readonly CatalogModel[] | undefined {
  const { assets, poolId: canonical } = checkedView(input);
  if (available === undefined) return undefined;
  const tiers = tierFloors(assets);
  const resolve = resolver(catalog);
  const context: Context = {
    catalog,
    assets,
    now,
    resolve,
    access: standingEmergencyAccess(assets, catalog, now),
    canonical: poolId ?? canonical,
    avoid: avoidMatch(assets, resolve),
  };
  const models = candidateModels(context, available, floor, tiers);
  if (models.length === 0 && preference(assets, "below_tier") === "proceed")
    return candidateModels(context, available, 0, tiers);
  return models;
}
