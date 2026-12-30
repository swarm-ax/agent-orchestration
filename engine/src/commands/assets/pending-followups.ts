import type { YamlMap } from "../../core/yaml.ts";
import { expired, followupEntries, notYet } from "../../outcomes/followups.ts";
import { fieldText } from "../../outcomes/need-match.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { deferNow } from "../shared/result.ts";
import { assetReadiness } from "./followups-readiness.ts";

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
  const pools = models.pools(assets);
  for (const pool of pools) {
    const id = pool.get("id");
    if (typeof id !== "string" || id === "") continue;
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
  const ready = assetReadiness(assets, catalog, now, poolId);
  return candidates.filter(
    (entry) => ready(fieldText(entry, "needs"), entry.get("fail_on_low") === true).length > 0,
  );
}
