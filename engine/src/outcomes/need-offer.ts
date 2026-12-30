import type { YamlMap } from "../core/yaml.ts";
// `find_usable_in_available` of orch_dispatch_quota.py, for one offer: the label of the pool that
// can serve a follow-up through it.
import { truthy, type Catalog } from "../reviewer-selection/catalog.ts";
import { instanceBlocked } from "../reviewer-selection/efforts.ts";
import { emergencyEfforts, tierFloors } from "../reviewer-selection/floors.ts";
import { offerModel } from "../reviewer-selection/offers.ts";
import { avoidMatch, modelGroup, modelPolicy } from "../reviewer-selection/policy.ts";
import { modelLock, providerState, scopeState, type Now } from "../reviewer-selection/quota.ts";
import type { Resolve } from "../reviewer-selection/resolve.ts";
import { matches, fieldText } from "./need-match.ts";

const POOL_DATA = ["status", "used_percent", "window", "windows", "exhausted_until", "resets_at"];

export type GrantAccess = (
  model: YamlMap,
  provider: string,
) => { allowed: boolean; blocked: ReadonlySet<string | null> };
type Scan = {
  access?: GrantAccess | undefined;
  poolId?: ((provider: string) => string) | undefined;
  catalog: Catalog;
  assets: YamlMap;
  now: Now;
  resolve: Resolve;
};

/** The offer's pool and model when both are open to a follow-up. */
function open(scan: Scan, canon: string, provider: string, mid: string, closed: readonly string[]) {
  const { assets, now, resolve } = scan;
  const { pool, status } = providerState(assets, canon, now);
  const model = offerModel(resolve, mid, pool);
  if (model === undefined) return undefined;
  const grant = scan.access?.(model, provider);
  if (!(grant?.allowed ?? model.get("cost") !== "emergency")) return undefined;
  if (model.get("rating") === "unrated") return undefined;
  if (truthy(pool.get("pay_per_use")) || closed.includes(status)) return undefined;
  const policy = modelPolicy(pool, mid, model, undefined, avoidMatch(assets, resolve));
  return policy === "avoid" ? undefined : { pool, model, grant };
}

/** A group with nothing but individual locks, which is never a pool. */
export const carriesLocks = (group: YamlMap): boolean =>
  truthy(group.get("exhausted_models")) && !POOL_DATA.some((key) => group.has(key));

const canonOf = (scan: Scan, provider: string): string => scan.poolId?.(provider) ?? provider;

/** `_pool_need`: resolve `provider:<alias>/...` to its canonical pool ID. */
export function poolNeed(need: string, poolId?: (provider: string) => string): string {
  if (poolId === undefined || !need.toLowerCase().startsWith("provider:")) return need;
  const rest = need.slice("provider:".length);
  const slash = rest.indexOf("/");
  if (slash < 0) return need;
  return `provider:${poolId(rest.slice(0, slash))}${rest.slice(slash)}`;
}

/** The label of the pool that can serve `need` through this offer, else undefined. */
export function usableThrough(
  scan: Scan,
  pair: string,
  need: string,
  failOnLow: boolean,
): string | undefined {
  const { catalog, assets, now, resolve } = scan;
  const colon = pair.indexOf(":");
  const provider = colon < 0 ? pair : pair.slice(0, colon);
  const mid = colon < 0 ? "" : pair.slice(colon + 1);
  const canon = canonOf(scan, provider);
  const closed = failOnLow ? ["exhausted", "low"] : ["exhausted"];
  const found = open(scan, canon, provider, mid, closed);
  if (found === undefined) return undefined;
  const { pool, model } = found;
  const group = modelGroup(pool, mid, model);
  const real = group !== undefined && !carriesLocks(group) ? group : undefined;
  const name = real?.get("name");
  const groupName = real !== undefined && truthy(name) ? fieldText(real, "name") : undefined;
  const blocked = instanceBlocked(
    pool,
    found.grant?.blocked ?? emergencyEfforts(catalog),
    mid,
    model,
    resolve,
  );
  const offer = { model, blocked, provider: canon, group: groupName };
  if (!matches(need, offer, tierFloors(assets))) return undefined;
  if (group === undefined) return provider;
  const lock = modelLock(group, mid, model, now);
  if (closed.includes(scopeState(group, now).status)) return undefined;
  if (lock?.until !== undefined && !lock.expired) return undefined;
  return real === undefined ? provider : `${provider} (${groupName ?? "group"})`;
}

/** A catalog model eligible for a pending follow-up through the given pool and quota scope. */
export function usableInPool(
  scan: Scan,
  pool: YamlMap,
  provider: string,
  model: YamlMap,
  mid: string,
  group: YamlMap | undefined,
  need: string,
  closed: readonly string[],
): boolean {
  const { catalog, assets, now, resolve } = scan;
  const grant = scan.access?.(model, provider);
  if (!(grant?.allowed ?? model.get("cost") !== "emergency")) return false;
  if (model.get("rating") === "unrated") return false;
  if (modelPolicy(pool, mid, model, group, avoidMatch(assets, resolve)) === "avoid") return false;
  if (group !== undefined) {
    const lock = modelLock(group, mid, model, now);
    if (
      closed.includes(scopeState(group, now).status) ||
      (lock?.until !== undefined && !lock.expired)
    )
      return false;
  }
  const name = group !== undefined && !carriesLocks(group) ? group.get("name") : undefined;
  const blocked = instanceBlocked(
    pool,
    grant?.blocked ?? emergencyEfforts(catalog),
    mid,
    model,
    resolve,
  );
  return matches(
    need,
    {
      model,
      blocked,
      provider,
      group: group !== undefined && truthy(name) ? fieldText(group, "name") : undefined,
    },
    tierFloors(assets),
  );
}
