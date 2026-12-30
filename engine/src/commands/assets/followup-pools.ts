import { partitions } from "../../commands-routing/reviewer-pacing.ts";
import { strip, type YamlMap } from "../../core/yaml.ts";
import { carriesLocks } from "../../outcomes/need-offer.ts";
import { catalogModels } from "../../reviewer-selection/catalog.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { scalarText } from "./followups-render.ts";

export function quotaGroups(pool: YamlMap): YamlMap[] {
  const groups = pool.get("groups");
  return Array.isArray(groups)
    ? groups.filter(
        (g): g is YamlMap =>
          g instanceof Map && !models.truthy(g.get("unprobed")) && !carriesLocks(g),
      )
    : [];
}

export function inferredFamily(pool: YamlMap): string {
  const family = pool.get("family");
  if (models.truthy(family)) return strip(scalarText(family)).toLowerCase();
  const probe = pool.get("probe");
  const kind = probe instanceof Map ? scalarText(probe.get("kind")).toLowerCase() : "";
  const id = scalarText(pool.get("id")).toLowerCase();
  if (kind === "claude" || id.includes("claude") || id.includes("anthropic")) return "anthropic";
  if (kind === "codex" || id.includes("codex") || id.includes("openai")) return "openai";
  if (kind === "antigravity" || id.includes("gemini") || id.includes("google")) return "google";
  return "";
}

type PoolOffer = { pair: string; pool: YamlMap; mid: string; group?: YamlMap; model?: YamlMap };

export function assetOffers(assets: YamlMap, catalog: YamlMap): PoolOffer[] {
  const availableModels = catalogModels(catalog);
  return models.pools(assets).flatMap<PoolOffer>((pool) => {
    const id = pool.get("id");
    if (typeof id !== "string" || !id || models.truthy(pool.get("pay_per_use"))) return [];
    const groups = quotaGroups(pool);
    if (groups.length && partitions(pool))
      return groups.flatMap((group) => {
        const mids = group.get("models");
        return Array.isArray(mids)
          ? mids.map((value) => {
              const mid = scalarText(value);
              return { pair: `${id}:${mid}`, pool, mid, group };
            })
          : [];
      });
    const family = inferredFamily(pool);
    return family === ""
      ? []
      : availableModels
          .filter((model) => scalarText(model.get("family")).toLowerCase() === family)
          .map((model) => {
            const mid = scalarText(model.get("id"));
            return { pair: `${id}:${mid}`, pool, mid, model };
          });
  });
}
