// Model identity for review evidence, as the reviewer identity of a round reads it: the catalog model
// a name resolves to and when two spellings name one model (orch_review_models), when a reviewer may
// review an author's work in a fresh context (orch_review_policy), and the one model a misspelled name
// suggests (orch_assets_models.suggest_review_model). Text outside ASCII defers, since Python's Unicode
// tables lowercase, casefold and strip it; where Python's loose reads raise, the port raises alike.
import { pyStrip } from "../../commands-dispatch/pycompat.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { family, modelNames, norm } from "../../reviewer-selection/entry.ts";
import type { Catalog, CatalogModel } from "../../reviewer-selection/entry.ts";
import { Defer, isAscii } from "./report-text.ts";
import { PythonRaises } from "./values.ts";

const SUFFIX = pythonRegex(String.raw`\s*@\s*\S+$`);
const JOINED = pythonRegex(String.raw`[+,;&|@]|\s+(?:and|with)\s+`);
const SEPARATORS = pythonRegex(String.raw`[.\s_-]+`, "g");
const SNAPSHOT = pythonRegex(String.raw`(?:-(?:latest|20\d\d-?\d\d-?\d\d))+$`);
const VERSION = pythonRegex(String.raw`-v\d+(?=:\d+$)`, "g");
const LETTER = pythonRegex("[a-z]");

/** `text`, which Python's str methods read as these ASCII rules do. */
function ascii(text: string): string {
  if (!isAscii(text)) throw new Defer("a model spelling outside ASCII needs Python's str methods");
  return text;
}
/** `text.strip().lower()`, which `casefold()` equals in ASCII. */
const folded = (text: string): string => strip(ascii(text)).toLowerCase();

/** Python truthiness of a parsed YAML value. */
function yamlTruthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === "")
    return false;
  if (Array.isArray(value)) return value.length > 0;
  return value instanceof Map ? value.size > 0 : true;
}

/** `re.split(r"[:/]", text, maxsplit=1)` when it splits. */
export function splitPrefix(text: string): readonly [string, string] | undefined {
  for (let at = 0; at < text.length; at++) {
    const char = text.charAt(at);
    if (char === ":" || char === "/") return [text.slice(0, at), text.slice(at + 1)];
  }
  return undefined;
}

/** The model's id when it is nonempty text. */
function textId(model: CatalogModel | undefined): string | undefined {
  const id = model?.get("id");
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** The id of a model a resolver returned: nonempty text. */
export function modelId(model: CatalogModel): string {
  const id = textId(model);
  if (id === undefined) throw new Defer("a resolved model has no text id");
  return id;
}

/** `(catalog or {}).get("models") or ()`: the mappings a resolver reads. */
function mappings(catalog: Catalog): CatalogModel[] {
  const models = catalog.get("models");
  if (!yamlTruthy(models)) return [];
  if (!Array.isArray(models)) throw new Defer("the catalog models are not a list");
  return models.filter((model): model is CatalogModel => model instanceof Map);
}

/** `_aliases(model)` (orch_review_models): its nonempty text aliases. */
function aliases(model: CatalogModel): string[] {
  const listed = model.get("aliases");
  if (!Array.isArray(listed)) return [];
  return listed.filter((alias): alias is string => typeof alias === "string" && alias !== "");
}

/** `_namespaces(model)`: its provider and family, stripped and lowercased. */
function namespaces(model: CatalogModel): Set<string> {
  const spaces = new Set<string>();
  for (const field of ["provider", "family"]) {
    const value = model.get(field);
    if (typeof value === "string" && folded(value) !== "") spaces.add(folded(value));
  }
  return spaces;
}

/** `_identity_spelling(id)`: lowercase, with dots and underscores as dashes. */
const identitySpelling = (id: string): string =>
  ascii(id).toLowerCase().replaceAll(".", "-").replaceAll("_", "-");
const identitySpellings = (model: CatalogModel, id: string): Set<string> =>
  new Set([id, ...aliases(model)].map(identitySpelling));

/** `_namespaced_match(source, target)`: a `namespace:model` spelling of `source` names `target`. */
function namespacedMatch(
  source: CatalogModel,
  from: string,
  target: CatalogModel,
  to: string,
): boolean {
  const spaces = namespaces(target);
  if (spaces.size === 0) return false;
  const targets = identitySpellings(target, to);
  for (const raw of [from, ...aliases(source)]) {
    const parts = splitPrefix(folded(raw));
    if (parts !== undefined && spaces.has(parts[0]) && targets.has(identitySpelling(parts[1])))
      return true;
  }
  return false;
}

/** `same_model(left, right)` (orch_review_models): two spellings of one model. */
export function sameSpelling(
  left: CatalogModel | undefined,
  right: CatalogModel | undefined,
): boolean {
  const [from, to] = [textId(left), textId(right)];
  if (left === undefined || right === undefined || from === undefined || to === undefined)
    return false;
  const [mine, theirs] = [identitySpellings(left, from), identitySpellings(right, to)];
  if ([...mine].some((spelling) => theirs.has(spelling))) return true;
  return namespacedMatch(left, from, right, to) || namespacedMatch(right, to, left, from);
}

/** `_match_rank(model, name)`: 0 for its id, 1 for an alias, 2 for its id with dots as dashes. */
function matchRank(model: CatalogModel, id: string, name: string): number | undefined {
  const own = ascii(id).toLowerCase();
  if (name === own) return 0;
  if (aliases(model).some((alias) => name === ascii(alias).toLowerCase())) return 1;
  return name.replaceAll(".", "-") === own.replaceAll(".", "-") ? 2 : undefined;
}

/**
 * `resolve_review_model(catalog, value, accept_norm=)`: the one model of the best match rank, else
 * none. `acceptNorm` also takes the one model whose normalized id is the name, and refuses a name
 * that two normalized ids, or a normalized id and another model's match, share.
 */
export function resolveReviewModel(
  catalog: Catalog,
  value: unknown,
  acceptNorm = false,
): CatalogModel | undefined {
  if (typeof value !== "string") return undefined;
  const name = folded(value);
  if (name === "") return undefined;
  const models = mappings(catalog);
  const normed = acceptNorm ? models.filter((model) => normId(model) === name) : [];
  if (normed.length > 1) return undefined;
  const best = bestMatches(models, name);
  if (best.length === 0) return normed[0];
  const [one] = best;
  if (best.length !== 1 || (normed.length > 0 && textId(normed[0]) !== textId(one)))
    return undefined;
  return one;
}

/** `_norm(model["id"])` for a model with a nonempty text id. */
function normId(model: CatalogModel): string | undefined {
  const id = textId(model);
  return id === undefined ? undefined : norm(ascii(id));
}

/** `norm_ambiguous(catalog, value)`: two models' normalized ids are the name. */
export function normAmbiguous(catalog: Catalog, value: unknown): boolean {
  if (typeof value !== "string") return false;
  const name = folded(value);
  return name !== "" && mappings(catalog).filter((model) => normId(model) === name).length > 1;
}

/** The models of the best match rank for `name`, in catalog order. */
function bestMatches(models: readonly CatalogModel[], name: string): CatalogModel[] {
  const prefixed = splitPrefix(name);
  const ranked = new Map<number, CatalogModel[]>();
  for (const model of models) {
    const id = textId(model);
    if (id === undefined) continue;
    let rank = matchRank(model, id, name);
    if (rank === undefined && prefixed !== undefined && prefixed[0] !== "") {
      const inner = namespaces(model).has(prefixed[0])
        ? matchRank(model, id, prefixed[1])
        : undefined;
      if (inner !== undefined) rank = 3 + inner;
    }
    if (rank !== undefined) ranked.set(rank, [...(ranked.get(rank) ?? []), model]);
  }
  return ranked.get(Math.min(...ranked.keys())) ?? [];
}

/** `_identity_key(leaf)`: separator runs as one dash, without `-latest` or dated snapshot suffixes. */
const identityKey = (leaf: string): string =>
  strip(leaf).replaceAll(SEPARATORS, "-").replace(SNAPSHOT, "");

/** `_identity_leaf(name, known)`: the model side of a bare `a:b`, preferring a known key. */
function identityLeaf(name: string, known: ReadonlySet<string>): string {
  const leaf = name.slice(name.lastIndexOf("/") + 1).replaceAll(VERSION, "");
  const colon = leaf.indexOf(":");
  if (colon < 0) return leaf;
  const model = leaf.slice(0, colon);
  if (name.includes("/")) return model;
  const rest = leaf.slice(colon + 1);
  const candidate = rest.includes(":") ? rest.slice(0, rest.indexOf(":")) : rest;
  const [first, second] = [identityKey(model), identityKey(candidate)];
  const route = !first.includes("-") && second.includes("-") && LETTER.test(second);
  return !known.has(first) && (known.has(second) || route) ? candidate : model;
}

/** `_identity_keys(model, known)`: the keys of its id, name and aliases; none where unsure. */
function identityKeys(model: CatalogModel, known: ReadonlySet<string> = new Set()): Set<string> {
  const listed = model.get("aliases");
  const none = new Set<string>();
  if (model.get("coordinator") === true || !yamlTruthy(model.get("id"))) return none;
  if (listed !== undefined && listed !== null && !Array.isArray(listed)) return none;
  const rawValues = [model.get("id"), model.get("name")];
  if (Array.isArray(listed)) for (const alias of listed) rawValues.push(alias);
  const keys = new Set<string>();
  for (const raw of rawValues) {
    if (raw !== undefined && raw !== null && typeof raw !== "string") return none;
    if (raw === undefined || raw === null || raw === "") continue;
    const name = folded(raw).replace(SUFFIX, "");
    if (JOINED.test(name)) return none;
    const key = identityKey(identityLeaf(name, known));
    if (key === "") return none;
    keys.add(key);
  }
  return keys;
}

/** `spellings(model)` (orch_review_policy): its id and aliases, normalized. */
function spellings(model: CatalogModel): Set<string> {
  const listed = model.get("aliases");
  const rawValues = [model.get("id")];
  if (Array.isArray(listed)) for (const alias of listed) rawValues.push(alias);
  const keys = new Set<string>();
  for (const raw of rawValues)
    if (typeof raw === "string" && norm(ascii(raw)) !== "") keys.add(norm(raw));
  return keys;
}

/** `contained(a, b)`: a spelling of one is a run of whole words of the other's. */
function contained(left: CatalogModel, right: CatalogModel): boolean {
  const [mine, theirs] = [spellings(left), spellings(right)];
  for (const x of mine)
    for (const y of theirs)
      if (`-${y}-`.includes(`-${x}-`) || `-${x}-`.includes(`-${y}-`)) return true;
  return false;
}

const vouched = (model: CatalogModel): boolean =>
  !model.has("_review_vouched") || yamlTruthy(model.get("_review_vouched"));
const disjoint = (left: ReadonlySet<string>, right: ReadonlySet<string>): boolean =>
  ![...left].some((key) => right.has(key));

/** `independent(author, reviewer)`: two models that tell apart under every spelling. */
function independent(author: CatalogModel, reviewer: CatalogModel): boolean {
  const [mine, theirs] = [family(author), family(reviewer)];
  if (mine === undefined || theirs === undefined || sameSpelling(author, reviewer)) return false;
  const [left, right] = [identityKeys(author), identityKeys(reviewer)];
  if (left.size === 0 || right.size === 0 || !disjoint(left, right)) return false;
  if (
    !disjoint(identityKeys(author, right), right) ||
    !disjoint(identityKeys(reviewer, left), left)
  )
    return false;
  return mine !== theirs || (vouched(author) && vouched(reviewer) && !contained(author, reviewer));
}

/** `same_model(author, reviewer)` (orch_review_policy): one catalog entry, with a family. */
export function sameModel(author: CatalogModel, reviewer: CatalogModel): boolean {
  const [mine, theirs] = [family(author), family(reviewer)];
  if (mine === undefined || mine !== theirs) return false;
  const [left, right] = [identityKeys(author), identityKeys(reviewer)];
  return left.size > 0 && right.size > 0 && author.get("id") === reviewer.get("id");
}

/** `fresh_context_eligible(author, reviewer)`. */
export const freshContextEligible = (author: CatalogModel, reviewer: CatalogModel): boolean =>
  independent(author, reviewer) || sameModel(author, reviewer);

/** `{model["id"], *(model.get("aliases") or ())}`: the text members of the set Python builds. */
export function declaredNames(model: CatalogModel): Set<string> {
  const id = model.get("id");
  const listed = model.get("aliases");
  const names = new Set(typeof id === "string" ? [id] : []);
  if (!yamlTruthy(listed)) return names;
  // Python iterates text by code point, as Array.from does.
  if (typeof listed === "string") return new Set([...names, ...Array.from(listed)]);
  if (listed instanceof Map) return new Set([...names, ...listed.keys()]);
  const items = Array.isArray(listed) ? listed : undefined;
  if (items?.every((item) => !Array.isArray(item) && !(item instanceof Map)) !== true)
    throw new PythonRaises("the reviewer's aliases are not hashable items");
  for (const item of items) if (typeof item === "string") names.add(item);
  return names;
}

/** The catalog's models as `suggest_review_model` subscripts them, or the class Python raises. */
function subscripted(catalog: Catalog): CatalogModel[] {
  const listed = catalog.has("models") ? catalog.get("models") : [];
  if (listed === "" || (listed instanceof Map && listed.size === 0)) return [];
  if (!Array.isArray(listed)) throw new PythonRaises("the catalog models are not iterable models");
  const models: CatalogModel[] = [];
  for (const model of listed) {
    if (!(model instanceof Map)) throw new PythonRaises("a catalog model is not a mapping");
    if (!model.has("id")) throw new PythonRaises("a catalog model has no id", "KeyError");
    models.push(model);
  }
  return models;
}

/** `suggest_review_model(catalog, value)`: the one model a whole run of the name's words names. */
export function suggestReviewModel(catalog: Catalog, value: string): string | undefined {
  const query = norm(strip(ascii(value)).replace(SUFFIX, ""));
  if (query.length < 3 || !LETTER.test(query)) return undefined;
  const matches = new Set<string>();
  for (const model of subscripted(catalog)) {
    const id = model.get("id");
    if (typeof id !== "string") throw new Defer("str() of a model id that is not text");
    const keys = [id, ...modelNames(model)].map((name) => norm(ascii(name)));
    if (keys.some((key) => `-${key}-`.includes(`-${query}-`))) matches.add(id);
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

/** `_configured_pools(assets_path)`: the assets' provider ids, lowercased; none if unreadable. */
export function configuredPools(read: () => ReadonlyMap<string, unknown>): ReadonlySet<string> {
  let providers: unknown;
  try {
    providers = read().get("providers");
  } catch (error) {
    if (error instanceof Defer) throw error;
    return new Set();
  }
  const pools = new Set<string>();
  // Python iterates the value: text and mappings hold no provider mappings.
  if (!yamlTruthy(providers) || typeof providers === "string" || providers instanceof Map)
    return pools;
  if (!Array.isArray(providers)) throw new PythonRaises("the providers are not iterable");
  for (const provider of providers as unknown[]) {
    const id: unknown = provider instanceof Map ? provider.get("id") : undefined;
    if (typeof id !== "string") continue;
    if (!isAscii(id)) throw new Defer("a provider id outside ASCII needs str.strip");
    if (pyStrip(id) !== "") pools.add(pyStrip(id).toLowerCase());
  }
  return pools;
}
