import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { matches, fieldText } from "../../outcomes/need-match.ts";
import { carriesLocks, poolNeed, usableInPool, usableThrough } from "../../outcomes/need-offer.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { checkView, pools, providerConfig } from "../../reviewer-selection/exposed.ts";
import { offerModel } from "../../reviewer-selection/offers.ts";
import { assetOffers } from "./followup-pools.ts";
import { followupApprovalAccess } from "./followups-approvals.ts";

export const offerParts = (pair: string): [string, string] => {
  const colon = pair.indexOf(":");
  return colon < 0 ? [pair, ""] : [pair.slice(0, colon), pair.slice(colon + 1)];
};
export const realGroup = (group: YamlMap): boolean => !carriesLocks(group);

export function assetReadiness(
  assets: YamlMap,
  catalog: YamlMap,
  now: models.Now,
  poolId: (id: string) => string,
): (need: string, failOnLow: boolean) => string[] {
  const resolve = models.resolver(catalog);
  const access = followupApprovalAccess(assets, catalog, now, poolId);
  const scan = { assets, catalog, now, resolve, access };
  const rows = pools(assets);
  const offers = assetOffers(assets, catalog);
  return (need, failOnLow) => {
    const closed = failOnLow ? ["exhausted", "low"] : ["exhausted"];
    const met = new Set<YamlMap>();
    const labels = new Set<string>();
    for (const { pool, mid, group, model: original } of offers) {
      const provider = fieldText(pool, "id");
      const quota = providerConfig(rows, poolId(provider)) ?? pool;
      const scope = group ?? pool;
      if (met.has(scope) || closed.includes(models.scopeState(quota, now).status)) continue;
      if (group && models.modelPolicy(pool, undefined, undefined, group, () => false) === "avoid")
        continue;
      const model = original ?? resolve(mid, true, true)[0];
      if (!model) continue;
      const cap = group ?? models.modelGroup(pool, mid, model);
      if (!usableInPool(scan, pool, provider, model, mid, cap, need, closed)) continue;
      met.add(scope);
      const name = group?.get("name");
      labels.add(
        group
          ? `${provider} (${models.truthy(name) ? fieldText(group, "name") : "group"})`
          : provider,
      );
    }
    return [...labels];
  };
}
export function readiness(
  assets: YamlMap,
  catalog: YamlMap,
  available: string[] | undefined,
  now: models.Now,
  poolId: (id: string) => string,
  includePending: boolean,
): (entry: YamlMap) => { matched: boolean; usable: string } {
  checkView(assets);
  const access = followupApprovalAccess(assets, catalog, now, poolId);
  const scan = { assets, catalog, now, poolId, resolve: models.resolver(catalog), access };
  const inventory =
    available === undefined ? assetReadiness(assets, catalog, now, poolId) : undefined;
  const avoid = models.avoidMatch(assets, scan.resolve);
  const floors = models.tierFloors(assets);
  function matchesOffer(provider: string, mid: string, need: string): boolean {
    const pool = providerConfig(pools(assets), provider) ?? new Map<string, YamlValue>();
    const model = offerModel(scan.resolve, mid, pool);
    if (model === undefined || models.truthy(pool.get("pay_per_use"))) return false;
    const grant = access(model, provider);
    if (!grant.allowed || model.get("rating") === "unrated") return false;
    const group = models.modelGroup(pool, mid, model);
    if (models.modelPolicy(pool, mid, model, group, avoid) === "avoid") return false;
    const name = group !== undefined && realGroup(group) ? group.get("name") : undefined;
    const blocked = models.instanceBlocked(pool, grant.blocked, mid, model, scan.resolve);
    const groupName =
      group !== undefined && models.truthy(name) ? fieldText(group, "name") : undefined;
    return matches(need, { model, blocked, provider, group: groupName }, floors);
  }
  return (entry: YamlMap) => {
    const rawNeed = models.truthy(entry.get("needs")) ? fieldText(entry, "needs") : "";
    const need = rawNeed && available !== undefined ? poolNeed(rawNeed, poolId) : rawNeed;
    const after = entry.get("after");
    const waiting =
      entry.get("kind") === "resume" &&
      models.truthy(after) &&
      entry.get("on_recovery") !== true &&
      (models.parseTime(after, now) ?? now.ms) > now.ms;
    const labels = new Set<string>();
    let matched = false;
    const low = entry.get("fail_on_low") === true;
    if (inventory && need && !waiting) return { matched, usable: inventory(need, low).join(", ") };
    for (const pair of available ?? []) {
      const [provider, mid] = offerParts(pair);
      if (need && !waiting) {
        const label = usableThrough(scan, pair, need, low);
        if (label !== undefined) labels.add(label);
      }
      if (includePending && !matched) matched = matchesOffer(poolId(provider), mid, need);
    }
    return { matched, usable: [...labels].join(", ") };
  };
}
