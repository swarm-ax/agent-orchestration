import {
  isWholeDecimal,
  parseAssets,
  preference,
  type YamlMap,
  type YamlValue,
} from "../../core/entry.ts";
import { assetView, openAssets } from "../../host/assets.ts";
import { plainNode, pyPrintable, pythonOutputIsUtf8 } from "../../host/text.ts";
import { openThread } from "../../host/thread.ts";
import type { HostInput } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { aliasRepo, repoAliases } from "../landing/identity.ts";
import { deferNow } from "../shared/result.ts";

/** `_positive_int`: Python ignores a cap above this. */
const MAX_CAP = 2 ** 31 - 1;
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);

const pools = (assets: YamlMap): [string, YamlMap][] => {
  const list = assets.get("providers");
  if (!Array.isArray(list)) return [];
  return list.flatMap((pool): [string, YamlMap][] => {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    return pool instanceof Map && typeof id === "string" && id !== "" ? [[id, pool]] : [];
  });
};

/** Aliases and repeated or non-ASCII ids make Python's provider mapping more than a lookup. */
export function checkProviders(assets: YamlMap, reader: boolean, env: HostInput["env"]): void {
  const seen = new Set<string>();
  for (const [id, pool] of pools(assets)) {
    const key = casefold(id);
    if (
      (!reader && pool.has("aliases")) ||
      seen.has(key) ||
      (!PRINTABLE.test(id) && !(pyPrintable(id) && pythonOutputIsUtf8(env)))
    )
      deferNow("provider mapping needs Python");
    seen.add(key);
  }
}

export type Names = {
  /** `_alias_repo` of a repository name. */
  repoKey: (name: string) => string;
  /** `_pool_id`: the pool a provider name belongs to. */
  pool: (provider: string) => string;
};

const named = (value: YamlValue | undefined): boolean =>
  value !== undefined && !(value instanceof Map && value.size === 0);

function ownPool(assets: YamlMap, provider: string): string {
  const key = casefold(provider);
  return pools(assets).find(([id]) => casefold(id) === key)?.[0] ?? provider;
}

/** A replaced name Python's messages would show as written: ASCII, within `_shown`'s 80. */
function plainKey(name: string, key: string): string {
  if (key !== name && (key.length > 80 || !PRINTABLE.test(key)))
    deferNow("aliased repository name needs Python");
  return key;
}

/** Aliases are read through the host layer, which models both kinds. */
export function namesOf(input: HostInput, assets: YamlMap, scoped = false): Names {
  const aliased = named(preference(assets, "ledger.repo_aliases"));
  if (!aliased && pools(assets).every(([, pool]) => !pool.has("aliases")))
    return { repoKey: (name) => name, pool: (id) => ownPool(assets, id) };
  if (input.assetsPath.split("/").includes("..")) deferNow("assets path needs Python");
  const view = scoped ? assetView(input, assets) : openAssets(input);
  return {
    repoKey: (name) => plainKey(name, view.repoKey(name)),
    pool: (id) => view.canonicalProvider(id),
  };
}

export function validateScopedNames(content: string, path: string, assets: YamlMap): void {
  if (
    named(preference(assets, "ledger.repo_aliases")) ||
    pools(assets).some(([, pool]) => pool.has("aliases"))
  )
    parseAssets(content, path, plainNode, false, true);
}

export function failureNames(
  input: HostInput,
  assets: YamlMap,
  provider: string | undefined,
): Names & { aliases: ReadonlyMap<string, string> } {
  const aliases = repoAliases(assets);
  const pool =
    provider !== undefined && pools(assets).some(([, p]) => p.has("aliases"))
      ? namesOf(input, assets).pool
      : (id: string) => ownPool(assets, id);
  return { aliases, pool, repoKey: (name: string): string => aliasRepo(name, aliases) ?? name };
}

/** `_POSITIVE_INT` excludes YAML floats, including those that represent whole numbers. */
function hasProviderCap(pool: YamlMap): boolean {
  const cap = pool.get("max_concurrent");
  return (
    typeof cap === "number" &&
    Number.isInteger(cap) &&
    cap > 0 &&
    cap <= MAX_CAP &&
    !isWholeDecimal(pool, "max_concurrent")
  );
}

/** Whether `configured_caps` contains any provider with an active receipt limit. */
export function hasConfiguredCaps(assets: YamlMap): boolean {
  const providers = assets.get("providers");
  return (
    Array.isArray(providers) &&
    providers.some(
      (pool) => pool instanceof Map && typeof pool.get("id") === "string" && hasProviderCap(pool),
    )
  );
}

/** `canonicalize_receipt`: the `provider_instance` a select carries, if any. */
export function providerInstance(
  { assets, pool }: Names & { assets: YamlMap },
  provider: string,
): string | undefined {
  const id = pool(provider);
  if (id !== provider) return id;
  const found = pools(assets).find(([each]) => each === id)?.[1];
  return found !== undefined && hasProviderCap(found) ? id : undefined;
}

function hasOtherOverrides(scope: YamlValue | undefined): boolean {
  if (!(scope instanceof Map)) return false;
  const preferences = scope.get("preferences");
  return (
    [...scope.keys()].some((key) => key !== "preferences") ||
    (preferences instanceof Map && [...preferences.keys()].some((key) => key !== "ledger"))
  );
}

/** Ledger storage settings always come from the unscoped file. */
export function checkOverlays(
  assets: YamlMap,
  input?: HostInput,
  unscopedKeys: readonly string[] = [],
): void {
  if (!assets.has("harnesses")) return;
  const scopes = assets.get("harnesses");
  if (!(scopes instanceof Map)) deferNow("harness overlays need Python");
  const harness = input === undefined ? undefined : openThread(input).harness;
  const otherOverrides = harness !== undefined && hasOtherOverrides(scopes.get(harness));
  for (const name of scopes.keys()) {
    const scope = scopes.get(name);
    if (!(scope instanceof Map)) deferNow("harness overlays need Python");
    const own = scope.get("preferences");
    if (own === undefined) continue;
    if (!(own instanceof Map)) deferNow("harness preferences need Python");
    if (!own.has("ledger")) continue;
    if (input !== undefined && !otherOverrides && name !== harness) continue;
    const ledger = own.get("ledger");
    if (
      input === undefined ||
      otherOverrides ||
      !(ledger instanceof Map) ||
      [...ledger.keys()].some((key) => !unscopedKeys.includes(key))
    )
      deferNow("harness preferences need Python");
  }
}
