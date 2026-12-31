// Price the model that actually ran using the catalog and provider view for this log call.
import { isWholeDecimal, type YamlMap } from "../../core/entry.ts";
import { inferProbe, UNPROVEN } from "../../host/quirks.ts";
import { PyFloat } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import type { LogAssets } from "./log-assets.ts";
import { rowLine } from "./note.ts";

const FIELD = "fast_quota_multiplier";

type Multiplier = number | PyFloat | null;
export type Tier = { service_tier: string; quota_multiplier: Multiplier };

export function tieredRowLine(
  before: Record<string, unknown>,
  tier: Tier,
  after: Record<string, unknown>,
): string {
  const { service_tier, quota_multiplier } = tier;
  if (!(quota_multiplier instanceof PyFloat)) return rowLine({ ...before, ...tier, ...after });
  // Serialize the one Python float as a JSON number, between the two ordinary JSON objects.
  const prefix = rowLine({ ...before, service_tier }).slice(0, -2);
  const suffix = rowLine(after).slice(1);
  const separator = suffix.startsWith("}") ? "" : ",";
  return `${prefix},"quota_multiplier":${quota_multiplier.toString()}${separator}${suffix}`;
}

function quotaNumber(value: number, float: boolean): Multiplier {
  if (float && Number.isFinite(value)) return new PyFloat(value);
  if (Number.isSafeInteger(value)) return value;
  return deferNow("quota multiplier needs Python's numeric representation");
}

/** Legacy JSON rows keep floats apart from integers in the ledger reader. */
export function storedMultiplier(value: unknown): Multiplier | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value === "number") return quotaNumber(value, false);
  if (typeof value === "object" && Object.hasOwn(value, "\u0000float")) {
    const decimal = (value as Record<string, unknown>)["\u0000float"];
    if (typeof decimal === "number") return quotaNumber(decimal, true);
  }
  return deferNow("stored quota multiplier needs Python");
}

export function fastMultiplier(catalog: YamlMap, assets: LogAssets, provider: string): Multiplier {
  if (provider === "") return deferNow("fast provider needs Python");
  const canonical = assets.pool(provider);
  const providers = assets.assets.get("providers");
  if (providers !== undefined && providers !== null && !Array.isArray(providers))
    return deferNow("fast provider configuration needs Python");
  const pool = providers?.find((each) => each instanceof Map && each.get("id") === canonical);
  const probe = inferProbe(pool instanceof Map ? pool : new Map([["id", provider]]), canonical);
  if (probe === UNPROVEN) return deferNow("fast provider probe needs Python");
  const backend = probe instanceof Map ? probe.get("kind") : undefined;
  const quirks = catalog.get("quirks");
  for (const key of [provider, canonical, backend]) {
    const quirk = typeof key === "string" && quirks instanceof Map ? quirks.get(key) : undefined;
    if (!(quirk instanceof Map)) continue;
    const value = quirk.get(FIELD);
    if (typeof value === "number" && Number.isFinite(value) && value > 0)
      return quotaNumber(value, !Number.isInteger(value) || isWholeDecimal(quirk, FIELD));
  }
  if (pool === undefined && probe === undefined) return deferNow("fast provider needs Python");
  return null;
}
