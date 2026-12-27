import { partitions } from "../../commands-routing/reviewer-pacing.ts";
import { preference } from "../../core/assets.ts";
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { matches } from "../../outcomes/need-match.ts";
import { poolNeed, usableThrough } from "../../outcomes/need-offer.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { checkView, pools, providerConfig } from "../../reviewer-selection/exposed.ts";
import { offerModel } from "../../reviewer-selection/offers.ts";
import { deferNow } from "../shared/result.ts";
import { field, scalarText } from "./followups-render.ts";

export const offerParts = (pair: string): [string, string] => {
  const colon = pair.indexOf(":");
  return colon < 0 ? [pair, ""] : [pair.slice(0, colon), pair.slice(colon + 1)];
};
const poolData = ["status", "used_percent", "window", "windows", "exhausted_until", "resets_at"];
export const realGroup = (g: YamlMap): boolean =>
  !models.truthy(g.get("exhausted_models")) || poolData.some((key) => g.has(key));
type PoolOffer = { pair: string; partitioned: boolean; group?: YamlMap };
export function assetOffers(assets: YamlMap, catalog: YamlMap, listing = true): PoolOffer[] {
  const resolve = models.resolver(catalog);
  const catalogModels = catalog.get("models");
  return pools(assets).flatMap<PoolOffer>((pool) => {
    const id = pool.get("id");
    if (typeof id !== "string" || !id || models.truthy(pool.get("pay_per_use"))) return [];
    const probe = pool.get("probe");
    const kind = probe instanceof Map ? scalarText(probe.get("kind")).toLowerCase() : "";
    const label = id.toLowerCase();
    const groups = pool.get("groups");
    const maps = Array.isArray(groups) ? groups.filter((g): g is YamlMap => g instanceof Map) : [];
    const real = maps.filter((g) => !models.truthy(g.get("unprobed")) && realGroup(g));
    if (real.length && partitions(pool)) {
      return real.flatMap((group) => {
        const mids = group.get("models");
        if (!Array.isArray(mids)) return [];
        const policy = () => models.modelPolicy(pool, undefined, undefined, group, () => false);
        if (listing && policy() === "avoid") return [];
        return mids.map((value): PoolOffer => {
          const mid = scalarText(value);
          if (listing && models.modelGroup(pool, mid, offerModel(resolve, mid, pool)) !== group)
            deferNow("partitioned model shadowed by earlier group");
          return { pair: `${id}:${mid}`, partitioned: true, group };
        });
      });
    }
    let inferred = "";
    if (kind === "claude" || label.includes("claude") || label.includes("anthropic"))
      inferred = "anthropic";
    else if (kind === "codex" || label.includes("codex") || label.includes("openai"))
      inferred = "openai";
    else if (kind === "antigravity" || label.includes("gemini") || label.includes("google"))
      inferred = "google";
    const own = models.truthy(pool.get("family"))
      ? strip(field(pool, "family", "")).toLowerCase()
      : inferred;
    return !own || !Array.isArray(catalogModels)
      ? []
      : catalogModels
          .filter(
            (m): m is YamlMap => m instanceof Map && field(m, "family", "").toLowerCase() === own,
          )
          .map((m): PoolOffer => ({
            pair: `${id}:${field(m, "id", "")}`,
            partitioned: false,
          }));
  });
}
export function readiness(
  assets: YamlMap,
  catalog: YamlMap,
  available: string[] | undefined,
  now: models.Now,
  poolId: (id: string) => string,
): (entry: YamlMap) => { matched: boolean; usable: string } {
  checkView(assets);
  if (models.truthy(preference(assets, "approved_emergency")))
    deferNow("followup emergency approvals");
  const scan = { assets, catalog, now, poolId, resolve: models.resolver(catalog) };
  const candidates =
    available?.map((pair): PoolOffer => ({ pair, partitioned: true })) ??
    assetOffers(assets, catalog);
  const avoid = models.avoidMatch(assets, scan.resolve);
  const floors = models.tierFloors(assets);
  const emergency = models.emergencyEfforts(catalog);
  function matchesOffer(provider: string, mid: string, need: string): boolean {
    const pool = providerConfig(pools(assets), provider) ?? new Map<string, YamlValue>();
    const model = offerModel(scan.resolve, mid, pool);
    if (model === undefined || models.truthy(pool.get("pay_per_use"))) return false;
    if (model.get("cost") === "emergency" || model.get("rating") === "unrated") return false;
    const group = models.modelGroup(pool, mid, model);
    if (models.modelPolicy(pool, mid, model, group, avoid) === "avoid") return false;
    const name = group !== undefined && realGroup(group) ? group.get("name") : undefined;
    const blocked = models.instanceBlocked(pool, emergency, mid, model, scan.resolve);
    const groupName = models.truthy(name) ? scalarText(name) : undefined;
    return matches(need, { model, blocked, provider, group: groupName }, floors);
  }
  return (entry: YamlMap) => {
    const rawNeed = models.truthy(entry.get("needs")) ? scalarText(entry.get("needs")) : "";
    const need = rawNeed && available !== undefined ? poolNeed(rawNeed, poolId) : rawNeed;
    const after = entry.get("after");
    const waiting =
      entry.get("kind") === "resume" &&
      models.truthy(after) &&
      entry.get("on_recovery") !== true &&
      (models.parseTime(after, now) ?? now.ms) > now.ms;
    const labels = new Set<string>();
    let matched = false;
    for (const { pair, partitioned } of candidates) {
      const [provider, mid] = offerParts(pair);
      if (need && !waiting) {
        const label = usableThrough(scan, pair, need, entry.get("fail_on_low") === true);
        if (label !== undefined) labels.add(partitioned ? label : provider);
      }
      if (available !== undefined && !matched) matched = matchesOffer(poolId(provider), mid, need);
    }
    return { matched, usable: [...labels].join(", ") };
  };
}
