import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { expired, followupEntries, notYet } from "../../outcomes/followups.ts";
import { textOf } from "../../outcomes/need-match.ts";
import { usableInPool } from "../../outcomes/need-offer.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { deferNow } from "../shared/result.ts";
import { assetOffers, offerParts } from "./followups-readiness.ts";

/** `pending_ready_followups` when pause has no explicit harness offers. */
export function pendingReadyFollowups(
  catalog: models.Catalog,
  assets: YamlMap,
  now: models.Now,
  poolId: (provider: string) => string,
): YamlMap[] {
  const candidates = followupEntries(assets).filter(
    (entry) =>
      !expired(entry, assets, now) && !notYet(entry, now) && models.truthy(entry.get("needs")),
  );
  if (candidates.length === 0) return [];
  if (models.truthy(preference(assets, "approved_emergency")))
    deferNow("followup emergency approvals");
  const resolve = models.resolver(catalog);
  const scan = { catalog, assets, now, resolve };
  const pools = models.pools(assets);
  for (const pool of pools) {
    const id = textOf(pool.get("id"), "a provider");
    const groups = pool.get("groups");
    if (
      id.includes(":") ||
      (Array.isArray(groups) &&
        groups.some((group) => {
          const mids = group instanceof Map ? group.get("models") : undefined;
          return (
            models.truthy(mids) &&
            (!Array.isArray(mids) || mids.some((mid) => typeof mid !== "string"))
          );
        }))
    )
      deferNow("followup offers need Python");
  }
  const offers = assetOffers(assets, catalog, false);
  return candidates.filter((entry) => {
    const need = textOf(entry.get("needs"), "a need");
    const closed = entry.get("fail_on_low") === true ? ["exhausted", "low"] : ["exhausted"];
    let ready = false;
    const met = new Set<YamlMap>();
    for (const { pair, group } of offers) {
      const [provider, mid] = offerParts(pair);
      const pool = models.providerConfig(pools, provider);
      const quota = models.providerConfig(pools, poolId(provider));
      if (
        pool === undefined ||
        (quota !== undefined && closed.includes(models.scopeState(quota, now).status))
      )
        continue;
      const scope = group ?? pool;
      if (met.has(scope)) continue;
      const [model] = resolve(mid, group !== undefined, group !== undefined);
      if (model === undefined) continue;
      if (
        usableInPool(
          scan,
          pool,
          provider,
          model,
          mid,
          group ?? models.modelGroup(pool, mid, model),
          need,
          closed,
        )
      ) {
        ready = true;
        met.add(scope);
      }
    }
    return ready;
  });
}
