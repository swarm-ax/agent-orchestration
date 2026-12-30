// `_exposed_review_models` and `_resolve_offer_model` (orch_dispatch_reviewer.py,
// orch_assets_models.py), over the effective assets map. Python reads the provider through the
// harness view, where aliases identify a shared quota pool.
import type { YamlMap } from "../core/yaml.ts";
import { truthy } from "./catalog.ts";
import type { Catalog, CatalogModel } from "./catalog.ts";
import { resolver } from "./resolve.ts";
import { Defer, casefold, invalidSelection, offerText } from "./text.ts";

/** `(assets or {}).get("providers") or []`, iterated: only mappings can match a provider. */
export function pools(assets: YamlMap): YamlMap[] {
  const list = assets.get("providers");
  const out: YamlMap[] = [];
  if (!truthy(list) || typeof list === "string" || list instanceof Map) return out;
  if (!Array.isArray(list))
    invalidSelection(
      "providers is not iterable",
      "set providers to a list of pools in assets.yaml",
    );
  for (const item of list) if (item instanceof Map) out.push(item);
  return out;
}

/** The pool rows the harness view reads, refused where it would alias or reject them. */
export function checkPools(rows: readonly YamlMap[], resolvingAliases = false): void {
  const seen = new Set<string>();
  for (const row of rows) {
    const id = row.get("id");
    if (typeof id !== "string" || id === "") continue;
    if (!resolvingAliases && row.has("aliases"))
      throw new Defer("reviewer selection: provider aliases need the harness view");
    const key = casefold(id);
    if (seen.has(key))
      invalidSelection(
        `duplicate provider ID ${id}`,
        "merge the provider entries in assets.yaml and keep the most restrictive quota state",
      );
    seen.add(key);
  }
}

/** What building the harness view checks, before any offer is read. */
export function checkView(assets: YamlMap): void {
  if (Array.isArray(assets.get("providers"))) checkPools(pools(assets));
}

/** `_provider_config(assets, provider)`: the first pool whose ID matches case-insensitively. */
export function providerConfig(rows: readonly YamlMap[], provider: string): YamlMap | undefined {
  for (const row of rows) {
    const id = row.get("id");
    if (typeof id === "string" && casefold(id) === casefold(provider)) return row;
  }
  return undefined;
}

/** `_exposed_review_models`: the catalog model of each offered `provider:model` pair; undefined without offers. */
export function exposedModels(
  catalog: Catalog,
  assets: YamlMap,
  available: readonly string[] | undefined,
): readonly CatalogModel[] | undefined {
  checkView(assets);
  if (available === undefined) return undefined;
  const resolve = resolver(catalog);
  const models: CatalogModel[] = [];
  let rows: YamlMap[] | undefined;
  for (const raw of available) {
    const pair = offerText(raw);
    rows ??= pools(assets);
    const colon = pair.indexOf(":");
    const provider = colon < 0 ? pair : pair.slice(0, colon);
    const mid = colon < 0 ? "" : pair.slice(colon + 1);
    const [model] = resolve(mid, true, true);
    // A suffix-only match needs a configured pool before it can be dispatched.
    const suffixOnly = model !== undefined && resolve(mid, false, true)[0] === undefined;
    if (model !== undefined && !(suffixOnly && providerConfig(rows, provider) === undefined))
      models.push(model);
  }
  return models;
}
