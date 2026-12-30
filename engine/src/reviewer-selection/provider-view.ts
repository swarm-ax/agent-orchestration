// Provider aliases belong to one quota pool, independent of dispatch spelling.
import { detectHarness, scopedProviders } from "../commands/assets/provider-aliases.ts";
import { deferralReason } from "../commands/shared/result.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import type { Row } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { Catalog } from "./catalog.ts";
import {
  checkPools,
  checkView,
  exposedModels as exposed,
  pools as providerPools,
} from "./exposed.ts";
import { casefold, Defer, invalidSelection, offerText } from "./text.ts";

export { offerText };

const PROVIDER_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);

// The projection keeps ambiguous, inactive names until a caller actually looks one up.
const unresolved = new WeakMap<YamlValue[], Set<string>>();

/** `HarnessAssets`' global alias map: lowercased alias to the one pool it names. */
function aliasMap(pools: readonly YamlValue[]): Map<string, string> {
  const found = new Map<string, string>();
  const ids = new Map<string, string>();
  for (const pool of pools) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (typeof id === "string") ids.set(casefold(id), id);
  }
  for (const pool of pools) {
    if (!(pool instanceof Map) || !pool.has("aliases")) continue;
    const [id, aliases] = [pool.get("id"), pool.get("aliases")];
    if (aliases instanceof Map) throw new Defer("provider aliases by harness");
    if (typeof id !== "string" || !id) continue;
    if (!Array.isArray(aliases)) invalidAliases("an invalid provider alias list or pool ID");
    for (const alias of aliases) {
      if (typeof alias !== "string" || !PROVIDER_ID.test(alias))
        invalidAliases("an invalid provider alias");
      const key = casefold(alias);
      const owner = ids.get(key) ?? found.get(key);
      if (owner !== undefined && owner !== id) invalidAliases("an ambiguous provider alias");
      found.set(key, id);
    }
  }
  return found;
}

function invalidAliases(problem: string): never {
  return invalidSelection(
    problem,
    "fix provider aliases in assets.yaml so each name identifies one pool",
  );
}

export type View = {
  /** The pools without their aliases, as the readers that do not build the view take them. */
  assets: YamlMap;
  /** An offer under the pool its provider names; the offered spelling stays the dispatch route. */
  shared: (pair: string) => string;
  /** `HarnessAssets.canonical_provider`: alias or case-insensitive pool ID to canonical pool ID. */
  poolId: (provider: string) => string;
  /** The ledger with each provider alias read as its pool, as Python's cooldown reader does. */
  rows: readonly Row[];
};

/** The harness view where only global provider aliases shape it, else a defer. */
export function viewed(assets: YamlMap, rows: readonly Row[]): View {
  if (assets.has("harnesses")) throw new Defer("per-harness settings");
  const pools = assets.get("providers");
  if (Array.isArray(pools)) checkPools(providerPools(assets), true);
  const aliases = Array.isArray(pools) ? aliasMap(pools) : new Map<string, string>();
  const ids = new Map<string, string>();
  for (const pool of Array.isArray(pools) ? pools : []) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (typeof id === "string" && id !== "") {
      const key = casefold(id);
      if (!ids.has(key)) ids.set(key, id);
    }
  }
  const pending = Array.isArray(pools) ? unresolved.get(pools) : undefined;
  const alias = (key: string) => {
    if (pending?.has(key) === true)
      invalidSelection("unscoped provider alias", "pass --harness with the provider alias's scope");
    return aliases.get(key);
  };
  const poolId = (provider: string): string => {
    const key = casefold(provider);
    return alias(key) ?? ids.get(key) ?? provider;
  };
  if (!Array.isArray(pools) || !pools.some((pool) => pool instanceof Map && pool.has("aliases")))
    return { assets, shared: (pair) => pair, poolId, rows };
  const pooled = (row: Row): Row => {
    const { provider } = row;
    const pool = typeof provider === "string" ? alias(casefold(provider)) : undefined;
    return pool === undefined ? row : { ...row, provider: pool };
  };
  const bare = pools.map((pool) => {
    if (!(pool instanceof Map)) return pool;
    const copy: YamlMap = new Map();
    for (const [key, value] of Array.from(pool)) if (key !== "aliases") copy.set(key, value);
    return copy;
  });
  const shared = (pair: string) => {
    const at = pair.indexOf(":");
    if (at < 0) return poolId(pair);
    const pool = alias(casefold(pair.slice(0, at)));
    return pool === undefined ? pair : `${pool}${pair.slice(at)}`;
  };
  return { assets: new Map(assets).set("providers", bare), shared, poolId, rows: rows.map(pooled) };
}

type HarnessEnv = Readonly<Record<string, string | undefined>>;

/** `HarnessAssets.harness`: `named` (`--harness`), else what the environment shows. */
export function effectiveHarness(env: HarnessEnv, named?: unknown): string | undefined {
  const explicit = typeof named === "string" ? strip(named) : "";
  return explicit === "" ? detectHarness(env) : explicit;
}

/** `HarnessAssets` over per-harness `aliases`: the lists the caller's harness sees, which `viewed`
 * reads as global ones. Assets without a per-harness map are returned as they are; an overlay
 * beside one defers here. Invalid alias configuration fails before the caller writes anything. */
export function harnessAliases(assets: YamlMap, env: HarnessEnv, named?: unknown): YamlMap {
  const pools = assets.get("providers");
  const mapped = (pool: YamlValue) => pool instanceof Map && pool.get("aliases") instanceof Map;
  if (!Array.isArray(pools) || !pools.some(mapped)) return assets;
  if (assets.has("harnesses")) throw new Defer("per-harness settings");
  try {
    const pending = new Set<string>();
    const view = scopedProviders(assets, effectiveHarness(env, named), pending);
    const projected = view.get("providers");
    if (pending.size && Array.isArray(projected)) unresolved.set(projected, pending);
    return view;
  } catch (error) {
    const reason = deferralReason(error);
    if (reason === undefined) throw error;
    if (reason === "duplicate provider id") checkPools(providerPools(assets), true);
    return invalidAliases(reason);
  }
}

/** Only readers that use the canonical pool may consume this view. */
export function checkedView(assets: YamlMap): View {
  const view = viewed(assets, []);
  checkView(view.assets);
  return view;
}

function sharedOffers(view: View, available: readonly string[] | undefined) {
  return available?.map((pair) => view.shared(offerText(pair)));
}

/** Python's exposure and eligibility readers share the pool lookup. Only the
 * reviewer floor reads scope receipts, separately from provider discovery. */
export function reviewOffers(
  catalog: Catalog,
  input: YamlMap,
  available: readonly string[] | undefined,
): Pick<View, "assets" | "poolId"> & {
  offers: readonly string[] | undefined;
  models: ReturnType<typeof exposed>;
} {
  const view = checkedView(input);
  const offers = sharedOffers(view, available);
  const models = exposed(catalog, view.assets, offers);
  return { assets: view.assets, poolId: view.poolId, offers, models };
}

export function exposedModels(
  catalog: Catalog,
  assets: YamlMap,
  available: readonly string[] | undefined,
): ReturnType<typeof exposed> {
  return reviewOffers(catalog, assets, available).models;
}
