// `load_catalog_with_local` (orch_assets.py): the bundled catalog merged with the
// `catalog.local.yaml` that sits next to assets.yaml. Maps keep key order and "__proto__" keys.
// A shape Python would fail on (a model that is not a mapping, an id that is not a string, ...)
// raises Defer, so Python reports it.
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { PyFloat } from "../commands/landing/forge/py-json.ts";
import { parseYaml, strip } from "../core/yaml.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { Defer, casefold, norm } from "./text.ts";

/** The loaded catalog, opaque to the review code. */
export type Catalog = YamlMap;
/** A catalog model entry as `orch_assets` loads it (`id`, `family`, `rating`, `aliases`, ...). */
export type CatalogModel = YamlMap;

type CatalogYaml = YamlValue<PyFloat>;
type ExactCatalog = YamlMap<PyFloat>;
const exactCatalogs = new WeakMap<Catalog, ExactCatalog>();

/** The merged YAML with Python's float types, for receipt fingerprints. */
export const catalogYaml = (catalog: Catalog): YamlMap<PyFloat> =>
  exactCatalogs.get(catalog) ?? catalog;

function unboxDecimals(value: CatalogYaml): YamlValue {
  if (value instanceof PyFloat) return value.value;
  if (Array.isArray(value)) return value.map(unboxDecimals);
  if (value instanceof Map)
    return new Map([...value].map(([key, item]) => [key, unboxDecimals(item)]));
  return value;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const NAME_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789-";

function defer(what: string): never {
  throw new Defer(`reviewer selection: ${what}`);
}

/** Python truthiness of a YAML value. */
export function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === "")
    return false;
  if (value instanceof PyFloat) return value.value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  return value instanceof Map ? value.size > 0 : true;
}

/** A truthy value as the text Python's `str()` would give; only strings are carried. */
export function keyText(value: CatalogYaml | undefined): string | undefined {
  if (!truthy(value)) return undefined;
  return typeof value === "string" ? value : defer("a model spelling is not a string");
}

function modelOf<T extends object>(value: YamlValue<T> | undefined): YamlMap<T> {
  return value instanceof Map ? value : defer("a catalog model is not a mapping");
}

/** `(catalog or {}).get("models") or []`, each entry checked to be a mapping. */
export function catalogModels<T extends object = never>(
  catalog: YamlMap<T> | undefined,
): YamlMap<T>[] {
  const models = catalog?.get("models");
  const out: YamlMap<T>[] = [];
  if (!truthy(models)) return out;
  if (!Array.isArray(models)) return defer("the catalog models are not a list");
  for (const item of models) out.push(modelOf(item));
  return out;
}

/** The id, aliases and name of a model, as `review_spellings` plus `name` list them. */
function spellingValues(model: ExactCatalog): CatalogYaml[] {
  const values: CatalogYaml[] = [model.get("id") ?? null];
  const aliases = model.get("aliases");
  if (Array.isArray(aliases)) for (const alias of aliases) values.push(alias);
  values.push(model.get("name") ?? null);
  return values;
}

/** The truthy spellings of a model, in `_model_keys` order. */
export function modelNames(model: CatalogModel): string[] {
  const names: string[] = [];
  for (const value of spellingValues(model)) {
    const text = keyText(value);
    if (text !== undefined) names.push(text);
  }
  return names;
}

function copy(source: ExactCatalog): ExactCatalog {
  const out: ExactCatalog = new Map();
  for (const [key, value] of source) out.set(key, value);
  return out;
}

/** `{**target, **source}`, written into `target`. */
function overlay(target: ExactCatalog, source: ExactCatalog): ExactCatalog {
  for (const [key, value] of source) target.set(key, value);
  return target;
}

function unique(items: string[]): CatalogYaml[] {
  const out: CatalogYaml[] = [];
  for (const item of items) if (!out.includes(item)) out.push(item);
  return out;
}

/** The list when every item is a string (`all(isinstance(p, str) ...)`), else undefined. */
function textList(value: CatalogYaml | undefined): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    out.push(item);
  }
  return out;
}

function readText(path: string, absentIsOk: boolean): string | undefined {
  if (absentIsOk)
    try {
      statSync(path);
    } catch {
      return undefined;
    }
  try {
    // Text mode reads \r\n and \r as \n.
    return utf8.decode(readFileSync(path)).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  } catch {
    return defer(`cannot read ${path}`);
  }
}

/** `value or {}` as the operand of `{**...}`. */
function spread(value: CatalogYaml | undefined): ExactCatalog {
  if (!truthy(value)) return new Map();
  return value instanceof Map ? value : defer("a catalog section is not a mapping");
}

/** `list(value or [])` for emergency_efforts: a list, or a mapping's keys; items are strings or null. */
function efforts(value: CatalogYaml | undefined, own: boolean): (string | null)[] {
  if (!truthy(value)) return [];
  const out: (string | null)[] = [];
  if (value instanceof Map && !own) {
    for (const key of value.keys()) out.push(key);
    return out;
  }
  if (!Array.isArray(value)) return defer("emergency_efforts is not a list");
  for (const item of value) {
    if (item !== null && typeof item !== "string")
      return defer("emergency_efforts has a scalar to coerce");
    out.push(item);
  }
  return out;
}

function dedupe(items: (string | null)[]): CatalogYaml[] {
  const out: CatalogYaml[] = [];
  for (const item of items) if (!out.includes(item)) out.push(item);
  return out;
}

function mergeRefusalPatterns(cat: ExactCatalog, extra: CatalogYaml | undefined): CatalogYaml {
  if (!(extra instanceof Map)) return extra ?? null;
  const own = cat.get("refusal_patterns");
  const base: ExactCatalog = own instanceof Map ? copy(own) : new Map();
  for (const [key, patterns] of extra) {
    const previous = textList(base.has(key) ? base.get(key) : []);
    const added = textList(patterns);
    const both = previous !== undefined && added !== undefined;
    base.set(key, both ? unique([...previous, ...added]) : patterns);
  }
  return base;
}

/** `^[a-z][a-z0-9-]*\.[a-z]` */
function dotted(text: string): boolean {
  const first = text.charAt(0);
  if (first < "a" || first > "z") return false;
  let at = 1;
  while (at < text.length && NAME_CHARS.includes(text.charAt(at))) at++;
  const next = text.charAt(at + 1);
  return text.charAt(at) === "." && next >= "a" && next <= "z";
}

/** `routed(model)`: a spelling names a route (`provider:model`, `a/b`, or `x.y`). */
export function routed(model: ExactCatalog): boolean {
  for (const raw of spellingValues(model)) {
    if (typeof raw !== "string") continue;
    if (raw.includes(":") || raw.includes("/") || dotted(casefold(strip(raw)))) return true;
  }
  return false;
}

function idOf(model: ExactCatalog): string {
  const id = model.get("id");
  return typeof id === "string" ? norm(id) : defer("a model has no string id");
}

function mergeModels(cat: ExactCatalog, loc: ExactCatalog): CatalogYaml[] {
  const byId = new Map<string, ExactCatalog>();
  const order: string[] = [];
  for (const model of catalogModels(cat)) {
    const key = idOf(model);
    byId.set(key, model);
    order.push(key);
  }
  const bundled = new Set(byId.keys());
  const local = loc.get("models");
  if (truthy(local) && !Array.isArray(local)) defer("the local models are not a list");
  for (const item of Array.isArray(local) ? local : []) {
    let model = modelOf(item);
    const key = idOf(model);
    const distinct = bundled.has(key) || model.get("review_distinct") === true;
    model.set("_review_vouched", distinct && !routed(model));
    const previous = byId.get(key);
    if (previous === undefined) order.push(key);
    else if (previous.get("coordinator") === true) {
      model = copy(model);
      model.set("coordinator", true);
    } else if (previous.has("coordinator") && !model.has("coordinator")) {
      model = copy(model);
      model.set("coordinator", previous.get("coordinator") ?? null);
    }
    byId.set(key, model);
  }
  const merged: CatalogYaml[] = [];
  for (const key of order) merged.push(byId.get(key) ?? new Map());
  return merged;
}

function merge(cat: ExactCatalog, loc: ExactCatalog): ExactCatalog {
  const merged = copy(cat);
  const versions = overlay(
    copy(spread(cat.get("index_versions"))),
    spread(loc.get("index_versions")),
  );
  merged.set("index_versions", versions);
  if (loc.has("refusal_patterns"))
    merged.set("refusal_patterns", mergeRefusalPatterns(cat, loc.get("refusal_patterns")));
  if (truthy(loc.get("emergency_efforts")))
    merged.set(
      "emergency_efforts",
      dedupe([
        ...efforts(cat.get("emergency_efforts"), true),
        ...efforts(loc.get("emergency_efforts"), false),
      ]),
    );
  if (loc.has("quirks")) {
    const quirks = loc.get("quirks") ?? null;
    const own = cat.get("quirks");
    const base: ExactCatalog = own instanceof Map ? copy(own) : new Map();
    merged.set("quirks", quirks instanceof Map ? overlay(base, quirks) : quirks);
  }
  merged.set("models", mergeModels(cat, loc));
  return merged;
}

/** `load_catalog_with_local(catalog_path, assets_path)`; the optional tracking sets are not carried. */
export function loadCatalog(
  catalogPath: string,
  assetsPath: string,
  readLocal = (path: string): string | undefined => readText(path, true),
): Catalog {
  const parsed = { hasWholeDecimals: false };
  const decimal = (value: number) => {
    if (!Number.isInteger(value)) return value;
    parsed.hasWholeDecimals = true;
    return new PyFloat(value);
  };
  const cat = parseYaml(readText(catalogPath, false) ?? "", { decimal });
  if (!(cat instanceof Map)) return defer("the catalog is not a mapping");
  for (const model of catalogModels(cat)) model.set("_review_vouched", true);
  const localText = readLocal(resolve(dirname(resolve(assetsPath)), "catalog.local.yaml"));
  const loc = localText === undefined ? undefined : parseYaml(localText, { decimal });
  const merged = loc instanceof Map ? merge(cat, loc) : cat;
  if (!parsed.hasWholeDecimals) return merged as Catalog;
  const catalog = unboxDecimals(merged) as Catalog;
  exactCatalogs.set(catalog, merged);
  return catalog;
}
