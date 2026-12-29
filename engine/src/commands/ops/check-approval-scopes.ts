import { partitions, windowsOf } from "../../commands-routing/reviewer-pacing.ts";
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { carriesLocks } from "../../outcomes/need-offer.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { approvalInstant, modelGroup, pools, truthy } from "../../reviewer-selection/entry.ts";
import { inferredFamily, quotaGroups } from "../assets/followup-pools.ts";
import { canonicalBoundScope, scopeKeys, windowKey } from "../assets/followups-approvals.ts";
import { scalarText } from "../assets/followups-render.ts";
import { instant } from "../prod-check/time.ts";
import { deferNow } from "../shared/result.ts";

const BASIC_FRACTION = pythonRegex(String.raw`([^0-9][0-9]{6})([0-9]{2,})([+-][0-9:.,]+)\Z`);
const BOUND_FIELDS = new Set(["scope", "resets_at", "used_percent"]);
const STANDARD_WINDOWS = new Set([
  "5h",
  "7d",
  "1d",
  "weekly",
  "seven_day",
  "five_hour",
  "session",
  "daily",
  "monthly",
]);

export const validPercent = (value: YamlValue | undefined): value is number =>
  typeof value === "number" && value >= 0 && value <= 100;

export function approvalStamp(value: YamlValue | undefined): ReturnType<typeof instant> {
  if (typeof value !== "string") return undefined;
  const normalized = value.endsWith("Z") ? value.slice(0, -1) + "+00:00" : value;
  const parsed = instant(normalized);
  // The shared reader decides; `instant` adds the ISO text.
  const read = approvalInstant(value);
  if (read === undefined) return undefined;
  const stamp = parsed ?? instant(normalized.replace(BASIC_FRACTION, "$1.$2$3"));
  // Only Python 3.14 reads hour 24, and this reader has always refused these spellings of it.
  if (stamp !== undefined || read.split === "hour24") return stamp;
  return deferNow("approval timestamp needs Python");
}

export function bindingError(bound: YamlValue | undefined): string | undefined {
  if (!Array.isArray(bound) || bound.length === 0) return "bound must contain probe readings";
  const seen = new Set<string>();
  for (const row of bound) {
    if (!(row instanceof Map) || row.size < 2 || [...row.keys()].some((k) => !BOUND_FIELDS.has(k)))
      return "invalid bound reading";
    const scope = row.get("scope");
    if (!canonicalBoundScope(scope)) return "invalid bound scope";
    if (seen.has(scope)) return "duplicate bound scope";
    seen.add(scope);
    if (row.has("resets_at") && approvalStamp(row.get("resets_at")) === undefined)
      return "bound.resets_at must be an ISO 8601 timestamp with offset";
    if (row.has("used_percent") && !validPercent(row.get("used_percent")))
      return "invalid bound.used_percent";
  }
  return undefined;
}

type Scope = { pool: YamlMap; scope: YamlMap };

/** Check validates against the base assets. Its account report may supply an effective provider ID. */
export function* approvalScopes(
  assets: YamlMap,
  provider: string,
  model: YamlMap | undefined,
): Generator<Scope> {
  for (const pool of pools(assets)) {
    if (model === undefined) {
      if (pool.get("id") !== provider) continue;
      for (const scope of [pool, ...quotaGroups(pool)]) yield { pool, scope };
      continue;
    }
    const mid = model.get("id");
    if (typeof mid !== "string") continue;
    const group = modelGroup(pool, mid, model);
    const family = inferredFamily(pool);
    const matches = group !== undefined && !carriesLocks(group);
    if (matches) yield { pool, scope: group };
    if (
      !partitions(pool) &&
      (matches || (family === "" && !truthy(pool.get("family"))) || family === model.get("family"))
    )
      yield { pool, scope: pool };
  }
}

/** Only a bound reading excludes a provider summary for a partitioned pool. */
export function bindingMatches(bound: YamlValue | undefined, scopes: Iterable<Scope>): boolean {
  if (!Array.isArray(bound)) return false;
  const keys = new Set(bound.map((row) => (row instanceof Map ? row.get("scope") : undefined)));
  for (const { pool, scope } of scopes) {
    if (typeof pool.get("id") !== "string") continue;
    if (scope === pool && partitions(pool)) continue;
    const name = scope.get("name");
    if (scope !== pool && name !== undefined && name !== null && typeof name !== "string") continue;
    if (scopeKeys(pool, scope).some((key) => keys.has(key))) return true;
  }
  return false;
}

export function knownResetWindow(window: string, scopes: Iterable<Scope>): boolean {
  if (STANDARD_WINDOWS.has(window.toLowerCase())) return true;
  const key = windowKey(window);
  for (const { scope } of scopes)
    if (
      [scope, ...windowsOf(scope)].some(
        (s) => windowKey(truthy(s.get("window")) ? scalarText(s.get("window")) : "") === key,
      )
    )
      return true;
  return false;
}

export function boundGrantActive(
  entry: YamlMap,
  assets: YamlMap,
  provider: string,
  now: number,
): boolean {
  const bound = entry.get("bound");
  if (bound === undefined || bindingError(bound) !== undefined) return false;
  const configured = preference(assets, "approvals.reset_drop_margin");
  const margin = configured === undefined ? 20 : configured;
  if (!validPercent(margin) || margin <= 0) return false;
  const backstop = approvalStamp(entry.get("backstop"));
  if (backstop !== undefined && BigInt(Math.round(now * 1000)) >= backstop.micros) return false;
  return bindingMatches(bound, approvalScopes(assets, provider, undefined));
}
