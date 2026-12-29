import type { YamlMap } from "../core/entry.ts";
import { providerQuirk, UNPROVEN } from "../host/quirks.ts";
import type { Catalog } from "../reviewer-selection/catalog.ts";
import { resolver } from "../reviewer-selection/resolve.ts";
import { modelSnapshotBase, norm } from "../reviewer-selection/text.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { deferNow, effectiveAssets, flagValue, type readArgs } from "./result.ts";

export type T3Pool = { id: string; canonical: string; pool: YamlMap | undefined };

export const t3EffortOptions = ["effort", "reasoningEffort", "thought_level"];

export function effortKey({ id, canonical, pool: configuredPool }: T3Pool): string | undefined {
  const explicit = configuredPool?.get("effort_key");
  if (typeof explicit === "string" && pyStrip(explicit) !== "") return pyStrip(explicit);
  const prefixes = ["claudeAgent", "codex", "antigravity"];
  return t3EffortOptions[
    prefixes.findIndex((prefix) => id.startsWith(prefix) || canonical.startsWith(prefix))
  ];
}

export function tierKey(
  { id, canonical, pool: configuredPool }: T3Pool,
  catalog: Catalog,
): string | undefined {
  const value: unknown = providerQuirk(catalog, configuredPool, id, canonical, "t3_tier_option");
  if (value === UNPROVEN) deferNow("observed settings need Python: pool policy");
  if (value !== undefined && value !== null && typeof value !== "string")
    deferNow("observed settings need Python: t3_tier_option");
  return value === null || value === "" ? undefined : value;
}

export const efforts = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];

export const normalizeEffort = (raw: string): string =>
  ["extra-high", "x-high"].includes(norm(raw)) ? "xhigh" : raw.toLowerCase();

export const fields = ["provider", "model", "effort", "service_tier"] as const;
export type DispatchField = (typeof fields)[number];

export type VerifiedSettings = {
  provider: string;
  model: string;
  effort: string;
  executed: string | null;
  requested: { provider: string; model: string; effort: string };
  reported: Record<DispatchField, string | null>;
  missing: DispatchField[];
  /** Verification is off: nothing was compared, so nothing is recorded as verified. */
  off?: boolean;
};

export type Observed = Record<
  "provider" | "model" | "effort" | "tier" | "executed",
  string | undefined
>;

export function observedFlags(args: ReturnType<typeof readArgs>): Observed {
  return {
    provider: flagValue(args, "--provider"),
    model: flagValue(args, "--model"),
    effort: flagValue(args, "--effort"),
    tier: flagValue(args, "--service-tier"),
    executed: flagValue(args, "--executed-model"),
  };
}

export function optionalValue(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const text = pyStrip(raw);
  if (["", "unknown", "unverified"].includes(text.toLowerCase())) return null;
  if (!isAscii(text)) deferNow("observed value");
  return isPrintable(raw) ? text : null;
}

function pool(assets: YamlMap, id: string): YamlMap | undefined {
  const providers = assets.get("providers");
  const lower = id.toLowerCase();
  return (Array.isArray(providers) ? providers : []).find((entry): entry is YamlMap => {
    if (!(entry instanceof Map)) return false;
    const raw = entry.get("id");
    return typeof raw === "string" && raw.toLowerCase() === lower;
  });
}

/** Canonical provider ID under the selected harness, as `canonical_provider` names it. */
export function canonicalPool(
  assets: YamlMap,
  id: string,
  harness?: string,
): [string, YamlMap | undefined] {
  const named = effectiveAssets(assets, harness).canonicalProvider(id);
  const found = pool(assets, named);
  return [found === undefined ? named : (found.get("id") as string), found];
}

export function snapshotResolver(catalog: Catalog): ReturnType<typeof resolver> {
  const resolve = resolver(catalog);
  return (name, allowPrefixes, allowFuzzy) => {
    const [model, ambiguous] = resolve(name, allowPrefixes, allowFuzzy);
    if (model !== undefined || ambiguous) return [model, ambiguous];
    const base = modelSnapshotBase(name);
    return base === name ? [undefined, false] : resolve(base, allowPrefixes, allowFuzzy);
  };
}

/** A tier whose equality under Python's casefold is proven. */
export function isStandardTier(tier: string, configured: unknown): boolean {
  const standard = Array.isArray(configured) ? configured : ["default", "standard", "auto"];
  return standard.some(
    (name: unknown) => typeof name === "string" && isAscii(name) && name.toLowerCase() === tier,
  );
}

/** The tiers a pool counts as standard, under the name Python reads them by. */
export function standardTiers(
  catalog: Catalog,
  config: YamlMap | undefined,
  provider: string,
  canonical: string,
): unknown {
  const tiers = providerQuirk(catalog, config, provider, canonical, "standard_service_tiers");
  return tiers === UNPROVEN ? deferNow("observed settings need Python: pool policy") : tiers;
}

/**
 * A harness may name the executed model `<id>-<effort>`. Only the receipt's effort passes here; any
 * other suffix stays unresolved, so Python reports it.
 */
export function executedModel(
  executed: string | null,
  effort: string,
  catalog: Catalog,
): string | null {
  if (executed === null || !executed.endsWith(`-${effort}`)) return executed;
  const resolve = resolver(catalog);
  const id = executed.slice(0, -effort.length - 1);
  const exact = resolve(executed, true, true)[0] === undefined;
  return exact && resolve(id, true, true)[0]?.get("id") === id ? id : executed;
}
