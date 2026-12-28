// Provider aliases belong to one quota pool, independent of dispatch spelling.
import { detectHarness, scopedProviders } from "../commands/assets/provider-aliases.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import type { Row } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { casefold as discoveryKey } from "../plan-catalog/states.ts";
import type { Catalog } from "./catalog.ts";
import { checkView, exposedModels as exposed } from "./exposed.ts";
import { casefold, Defer } from "./text.ts";

const PROVIDER_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);

/** `HarnessAssets`' global alias map: lowercased alias to the one pool it names. */
function aliasMap(pools: readonly YamlValue[]): Map<string, string> {
  const found = new Map<string, string>();
  const ids = new Set<string>();
  for (const pool of pools) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (typeof id === "string") ids.add(id.toLowerCase());
  }
  for (const pool of pools) {
    if (!(pool instanceof Map) || !pool.has("aliases")) continue;
    const [id, aliases] = [pool.get("id"), pool.get("aliases")];
    if (typeof id !== "string" || !PROVIDER_ID.test(id) || !Array.isArray(aliases))
      throw new Defer("provider aliases by harness");
    for (const alias of aliases) {
      if (typeof alias !== "string" || !PROVIDER_ID.test(alias))
        throw new Defer("an invalid provider alias");
      const key = alias.toLowerCase();
      if (ids.has(key) || found.has(key)) throw new Defer("an ambiguous provider alias");
      found.set(key, id);
    }
  }
  return found;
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
  const aliases = Array.isArray(pools) ? aliasMap(pools) : new Map<string, string>();
  const ids = new Map<string, string>();
  for (const pool of Array.isArray(pools) ? pools : []) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (typeof id === "string" && id !== "") {
      const key = casefold(id);
      if (!ids.has(key)) ids.set(key, id);
    }
  }
  const poolId = (provider: string): string => {
    // Discovery can supply Unicode IDs even when all configured IDs are ASCII.
    // A lookup must never throw and cause C6 to skip its cross-family hold.
    const key = discoveryKey(provider);
    return aliases.get(key) ?? ids.get(key) ?? provider;
  };
  if (!Array.isArray(pools) || !pools.some((pool) => pool instanceof Map && pool.has("aliases")))
    return { assets, shared: (pair) => pair, poolId, rows };
  const pooled = (row: Row): Row => {
    const { provider } = row;
    const pool = typeof provider === "string" ? aliases.get(provider.toLowerCase()) : undefined;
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
    const pool = aliases.get(pair.slice(0, at).toLowerCase());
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
 * beside one, or a shape Python may reject, defers here, before the caller writes anything. */
export function harnessAliases(assets: YamlMap, env: HarnessEnv, named?: unknown): YamlMap {
  const pools = assets.get("providers");
  const mapped = (pool: YamlValue) => pool instanceof Map && pool.get("aliases") instanceof Map;
  if (!Array.isArray(pools) || !pools.some(mapped)) return assets;
  if (assets.has("harnesses")) throw new Defer("per-harness settings");
  return scopedProviders(assets, effectiveHarness(env, named));
}

/** Only readers that use the canonical pool may consume this view. */
export function checkedView(assets: YamlMap): View {
  const view = viewed(assets, []);
  checkView(view.assets);
  return view;
}

function sharedOffers(view: View, available: readonly string[] | undefined) {
  return available?.map((pair) => {
    if (typeof pair !== "string") throw new Defer("reviewer selection: an offer is not a string");
    return view.shared(pair);
  });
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
