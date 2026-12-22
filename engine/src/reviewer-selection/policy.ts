// Model keys, provider groups, policies and per-model effort overrides (orch_assets_models.py,
// orch_harness.py, orch_assets.py `model_avoid_match`). Values Python would turn into text with
// `str()` raise Defer, so Python decides them.
import { preference } from "../core/assets.ts";
import { strip } from "../core/yaml.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import type { CatalogModel } from "./catalog.ts";
import { modelNames, truthy } from "./catalog.ts";
import type { Resolve } from "./resolve.ts";
import { Defer, modelSnapshotBase, modelSpellings, norm } from "./text.ts";

/** `_model_keys(mid, model)`: the normalised id plus the catalog id, aliases and name. */
export function modelKeys(mid: string, model: CatalogModel | undefined): Set<string> {
  const keys = new Set([norm(mid)]);
  if (model !== undefined) for (const name of modelNames(model)) keys.add(norm(name));
  return keys;
}

/** `norm(x)` of a value in a model list: only text is carried. */
function normOf(value: YamlValue | undefined): string {
  if (value === undefined || value === null) return "none";
  if (typeof value !== "string") throw new Defer("reviewer selection: a model name is not text");
  return norm(value);
}

/** `model_group(p, mid, model)`: the first probed group that covers the model. */
export function modelGroup(
  pool: YamlMap | undefined,
  mid: string,
  model: CatalogModel | undefined,
): YamlMap | undefined {
  const groups = pool?.get("groups");
  if (!Array.isArray(groups) || groups.length === 0) return undefined;
  const keys = modelKeys(mid, model);
  for (const group of groups) {
    if (!(group instanceof Map) || truthy(group.get("unprobed"))) continue;
    const models = group.get("models");
    if (Array.isArray(models) && models.length > 0) {
      if (models.some((name) => keys.has(normOf(name)))) return group;
    } else if (truthy(group.get("name")) && keys.has(normOf(group.get("name")))) return group;
  }
  return undefined;
}

/** `unreadable_groups(p)`: groups or model lists Python cannot read as lists of text. */
function unreadableGroups(pool: YamlMap | undefined): boolean {
  const raw = pool?.get("groups");
  if (raw === undefined || raw === null) return false;
  if (!Array.isArray(raw)) return true;
  for (const group of raw) {
    if (!(group instanceof Map)) return true;
    const models = group.get("models");
    if (models !== undefined && models !== null) {
      if (!Array.isArray(models)) return true;
      if (models.some((name) => typeof name !== "string")) return true;
    }
  }
  return false;
}

const RANKS = new Map([
  ["ending", 0],
  ["spend-first", 1],
  ["normal", 2],
  ["preserve", 3],
  ["avoid", 4],
]);

/** `restrictive_policy(policies)`: the strictest; a value that is not text counts as "avoid". */
function restrictive(policies: readonly YamlValue[]): string {
  let best = "avoid";
  let rank = -1;
  for (const value of policies) {
    const policy = typeof value === "string" ? value : "avoid";
    const own = RANKS.get(policy) ?? 2;
    if (own > rank) {
      best = policy;
      rank = own;
    }
  }
  return best;
}

/** `group_policy(pool, group)`. */
function groupPolicy(pool: YamlMap | undefined, group?: YamlMap): string {
  const policies: YamlValue[] = [
    pool !== undefined && pool.has("policy") ? (pool.get("policy") ?? null) : "normal",
  ];
  if (group !== undefined && group.has("policy")) policies.push(group.get("policy") ?? null);
  return restrictive(policies);
}

/** The lookup of `model_avoid_match`: whether a model spelling is listed under `models.avoid`. */
export type Avoid = (raw: string) => boolean;

function pendingKeys(raw: string): Set<string> {
  const keys = new Set<string>();
  for (const spelling of modelSpellings(raw, "/"))
    for (const text of [spelling, modelSnapshotBase(spelling)]) {
      const key = norm(text);
      if (key !== "") keys.add(key);
    }
  return keys;
}

/** `model_avoid_match(assets, resolve)`; undefined when no entry is configured. */
export function avoidMatch(assets: YamlMap, resolve: Resolve): Avoid | undefined {
  const listed = preference(assets, "models.avoid");
  const entries = Array.isArray(listed)
    ? listed.filter((item): item is string => typeof item === "string" && strip(item) !== "")
    : [];
  if (entries.length === 0) return undefined;
  const known = new Set<CatalogModel>();
  const pending = new Set<string>();
  for (const entry of entries) {
    const [model] = resolve(entry, true, true);
    if (model !== undefined) known.add(model);
    else for (const key of pendingKeys(entry)) pending.add(key);
  }
  return (raw) => {
    const [model] = resolve(raw, true, true);
    if (model !== undefined) return known.has(model);
    for (const key of pendingKeys(raw)) if (pending.has(key)) return true;
    return false;
  };
}

/** The pool's groups that list the model (or are named for it); `unreadable` when a group cannot be read. */
function coveringGroups(pool: YamlMap | undefined, keys: ReadonlySet<string>): YamlMap[] {
  const raw = pool?.get("groups");
  const covering: YamlMap[] = [];
  for (const candidate of Array.isArray(raw) ? raw : []) {
    if (!(candidate instanceof Map)) continue;
    const listed = candidate.get("models");
    const names = Array.isArray(listed) ? listed : [];
    const bad = listed !== undefined && listed !== null && !Array.isArray(listed);
    if (bad || names.some((name) => typeof name !== "string")) continue;
    const named = names.length === 0 && keys.has(normOf(candidate.get("name")));
    if (names.some((name) => keys.has(normOf(name))) || named) covering.push(candidate);
  }
  return covering;
}

/** `model_policy(p, mid, model, group, avoid=)`: the strictest policy that covers the model. */
export function modelPolicy(
  pool: YamlMap | undefined,
  mid: string | undefined,
  model: CatalogModel | undefined,
  group: YamlMap | undefined,
  avoid: Avoid | undefined,
): string {
  const named = mid !== undefined && mid !== "";
  if (named && avoid !== undefined && avoid(mid)) return "avoid";
  const covering = named ? coveringGroups(pool, modelKeys(mid, model)) : [];
  if (group !== undefined) covering.push(group);
  const policies =
    covering.length > 0 ? covering.map((item) => groupPolicy(pool, item)) : [groupPolicy(pool)];
  if (named && unreadableGroups(pool)) policies.push("avoid");
  return restrictive(policies);
}

/** `model_efforts_entry(pool, mid, model, resolve)`: the matched key and the efforts offered for it. */
export function effortsEntry(
  pool: YamlMap,
  mid: string,
  model: CatalogModel,
  resolve: Resolve,
): { key: string; offered: YamlValue | undefined } | undefined {
  const overrides = pool.get("model_efforts");
  if (!(overrides instanceof Map) || overrides.size === 0) return undefined;
  const id = model.get("id");
  const raw = strip(mid);
  if (typeof id === "string" && id !== "" && overrides.has(id))
    return { key: id, offered: overrides.get(id) };
  if (raw !== "" && overrides.has(raw)) {
    const [matched] = resolve(raw, true, true);
    if (matched === model) return { key: raw, offered: overrides.get(raw) };
  }
  for (const [key, offered] of overrides) {
    const [matched] = resolve(key, true, true);
    if (matched === model) return { key, offered };
  }
  return undefined;
}
