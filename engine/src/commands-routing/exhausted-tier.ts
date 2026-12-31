// `exhausted_tier_candidates` and `_cand_reset_dt`: when no offer meets the tier, which of them
// would once their quota renews, and when the first one does. Reads only.
import { parseWinTime } from "../commands/assets/exhaust-reset.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { carriesLocks } from "../outcomes/need-offer.ts";
import * as models from "../reviewer-selection/entry.ts";
import { bestEffort, COSTS } from "./rank.ts";
import { stageOf } from "./reviewer-identity.ts";
import { CADENCES, windowsOf } from "./reviewer-pacing.ts";
import type { implementerOffers } from "./reviewer-rank.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

export type Offers = ReturnType<typeof implementerOffers>;
/** What a scan of exhausted offers reads. */
export type ScanOffers = Pick<
  Offers,
  "author" | "assets" | "shared" | "poolId" | "grants" | "scan"
>;
/** An instant and the UTC offset, in minutes, that Python would print it with. */
type Reset = { ms: number; off: number };
type Row = {
  provider: string;
  id: string;
  group: string | undefined;
  individual: boolean;
  reset: Reset | undefined;
};

/** `parse_time`, keeping the offset. */
function resetAt(value: YamlValue | undefined, now: models.Now): Reset | undefined {
  const ms = models.parseTime(value, now);
  const written = parseWinTime(value, { ts: "", ms: now.ms, off: now.offsetMinutes });
  return ms === undefined || written === undefined ? undefined : { ms, off: written.off };
}

/** `parse_cadence_or_time`, when it is still ahead. */
function renewal(value: YamlValue | undefined, now: models.Now): Reset | undefined {
  const cadence = typeof value === "string" ? CADENCES.get(strip(value).toLowerCase()) : undefined;
  const at =
    cadence === undefined ? resetAt(value, now) : { ms: now.ms + cadence, off: now.offsetMinutes };
  return at !== undefined && at.ms > now.ms ? at : undefined;
}

/** The first (`sign` -1) or last (1) reset. Python's choice between two offsets of one instant
 * depends on its sort order. */
function extreme(sign: 1 | -1, found: readonly (Reset | undefined)[]): Reset | undefined {
  let best: Reset | undefined;
  for (const one of found)
    if (one !== undefined && (best === undefined || sign * (one.ms - best.ms) > 0)) best = one;
  if (best === undefined) return undefined;
  const { ms, off } = best;
  if (found.some((one) => one !== undefined && one.ms === ms && one.off !== off))
    deferNow("one reset written with two offsets");
  return best;
}

/** `_scope_exhausted_until`. */
function scopeUntil(scope: YamlMap, now: models.Now): Reset | undefined {
  const spent = windowsOf(scope).filter((window) => window.get("status") === "exhausted");
  const resets = spent.map((window) => resetAt(window.get("resets_at"), now));
  if (resets.some((one) => one === undefined)) return undefined;
  const own = scope.get("exhausted_until");
  const fallback = spent.length > 0 ? undefined : scope.get("resets_at");
  resets.push(resetAt(models.truthy(own) ? own : fallback, now));
  return extreme(1, resets);
}

/** `candidate_next_reset`, or `provider_next_reset` without a group. */
function announced(pool: YamlMap, group: YamlMap | undefined, now: models.Now): Reset | undefined {
  const renews = pool.get("renews");
  if (
    models.modelPolicy(pool, undefined, undefined, group, () => false) === "ending" &&
    models.truthy(renews)
  ) {
    const at = renewal(renews, now);
    if (at !== undefined) return at;
  }
  const values = [(group ?? pool).get("resets_at"), pool.get("resets"), renews];
  return extreme(
    -1,
    values.map((value) => renewal(value, now)),
  );
}

/** The offer's own lock that has not run out, with the offset it is written in. */
function ownLock(
  group: YamlMap | undefined,
  mid: string,
  model: YamlMap,
  now: models.Now,
): Reset | undefined {
  const lock = models.modelLock(group, mid, model, now);
  const locks = group?.get("exhausted_models");
  if (lock?.until === undefined || lock.expired || !(locks instanceof Map)) return undefined;
  const written = [...locks.values()].map((value) => resetAt(value, now));
  const at = extreme(
    1,
    written.filter((one) => one?.ms === lock.until),
  );
  // The ranking note prints this time in UTC.
  return at?.off === 0 ? at : deferNow("an individual lock outside UTC");
}

/** `_cand_reset_dt(allow_cadence=True)`: when the lock and every exhausted scope clear. */
function clears(
  pool: YamlMap,
  scopes: readonly YamlMap[],
  lock: Reset | undefined,
  now: models.Now,
): Reset | undefined {
  const resets = [lock];
  for (const scope of scopes) {
    let until = scopeUntil(scope, now);
    if (until === undefined) {
      if (windowsOf(scope).length > 0) return undefined;
      until = announced(pool, scope === pool ? undefined : scope, now);
    }
    resets.push(until);
  }
  return extreme(1, resets);
}

type SpentOffer = {
  provider: string;
  mid: string;
  found: models.CatalogModel;
  pool: YamlMap;
  group: YamlMap | undefined;
  scopes: YamlMap[];
};

function costKnown(model: models.CatalogModel): boolean {
  const cost = model.get("cost");
  // The compiled binary fails on a cast of a missing or listed cost.
  return typeof cost === "string" && COSTS.includes(cost);
}

/** An offer that would reach `floor` but whose pool, group or own lock is exhausted. */
function spentOffer(
  offers: ScanOffers,
  host: SelectHost,
  pair: string,
  floor: number,
): SpentOffer | undefined {
  const { author, assets, shared, poolId, grants, scan } = offers;
  const { now, resolve } = host;
  const provider = pair.slice(0, pair.indexOf(":"));
  const mid = pair.slice(provider.length + 1);
  const routed = shared(pair);
  const account = routed.slice(0, routed.indexOf(":"));
  const { pool, status } = models.providerState(assets, account, now);
  const [found] = resolve(mid, true, true);
  if (found === undefined) return undefined;
  const spent = status === "exhausted";
  if (author !== undefined && stageOf(author, found) === undefined)
    // Python advises on the identity of an offer that could otherwise review.
    return spent ? undefined : deferNow("an offer that may not review needs Python");
  for (const line of grants.skipped(found.get("id") as string)) scan.granted.add(line);
  const access = grants.access(found, account, poolId);
  if (!access.allowed || found.get("rating") === "unrated") return undefined;
  const blocked = models.instanceBlocked(pool, access.blocked, mid, found, resolve);
  if (typeof bestEffort(found, blocked, floor, undefined) === "string") return undefined;
  const avoid = models.avoidMatch(assets, resolve);
  const policy = models.modelPolicy(pool, mid, found, undefined, avoid);
  if (models.truthy(pool.get("pay_per_use")) || policy === "avoid") return undefined;
  const group = models.modelGroup(pool, mid, found);
  const scopes = spent ? [pool] : [];
  if (group !== undefined && models.scopeState(group, now).status === "exhausted")
    scopes.push(group);
  const lock = models.modelLock(group, mid, found, now);
  if (scopes.length === 0 && (lock?.until === undefined || lock.expired)) return undefined;
  return { provider, mid, found, pool, group, scopes };
}

/** Python's sort key reads the cost of every spent offer, whichever of them the caller then uses. */
export function requireSpentCosts(
  offers: ScanOffers,
  host: SelectHost,
  available: readonly string[],
  floor: number,
): void {
  for (const pair of available) {
    const [found] = host.resolve(pair.slice(pair.indexOf(":") + 1), true, true);
    if (found === undefined || costKnown(found)) continue;
    if (spentOffer(offers, host, pair, floor) !== undefined) deferNow("model cost");
  }
}

function exhaustedRow(
  offers: ScanOffers,
  host: SelectHost,
  pair: string,
  floor: number,
): Row | undefined {
  const offer = spentOffer(offers, host, pair, floor);
  if (offer === undefined) return undefined;
  const { provider, mid, found, pool, group, scopes } = offer;
  if (!costKnown(found)) deferNow("model cost");
  const lock = ownLock(group, mid, found, host.now);
  const name = group === undefined || carriesLocks(group) ? undefined : group.get("name");
  return {
    provider,
    id: found.get("id") as string,
    group: typeof name === "string" ? name : undefined,
    individual: scopes.length === 0,
    reset: clears(pool, scopes, lock, host.now),
  };
}

/** What the resume follow-up waits for. */
function resumeNeeds(rows: readonly Row[], tier: string): string {
  const [first] = rows;
  const only = (key: (row: Row) => string | undefined) =>
    rows.every((row) => row.provider === first?.provider && key(row) === key(first));
  if (first === undefined) return tier;
  if (rows.every((row) => row.individual))
    return only((row) => row.id) ? `provider:${first.provider}/${first.id}` : tier;
  const grouped = first.group !== undefined && first.group !== "" && only((row) => row.group);
  return grouped && !rows.some((row) => row.individual)
    ? `provider:${first.provider}/${first.group}/${tier}`
    : tier;
}

export type Exhausted = { reset: Reset | undefined; needs: string };

/** `undefined` when no exhausted offer would reach `floor`. */
export function exhaustedTier(
  offers: ScanOffers,
  host: SelectHost,
  available: readonly string[],
  tier: string,
  floor: number,
): Exhausted | undefined {
  const rows = available
    .map((pair) => exhaustedRow(offers, host, pair, floor))
    .filter((row) => row !== undefined);
  if (rows.length === 0) return undefined;
  const reset = extreme(
    -1,
    rows.map((row) => row.reset),
  );
  return { reset, needs: resumeNeeds(rows, tier) };
}
