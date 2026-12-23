import { isDeepStrictEqual } from "node:util";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resolveModel } from "../../reviewer-selection/entry.ts";

type Rule = (value: YamlValue) => boolean;

const oneOf = (names: string): Rule => {
  const all = names.split(" ");
  return (value) => typeof value === "string" && all.includes(value);
};
const scalar: Rule = (value) => !(value instanceof Map) && !Array.isArray(value);
const text: Rule = (value) => typeof value === "string" && value.trim() !== "";
const list =
  (item: Rule): Rule =>
  (value) =>
    Array.isArray(value) && value.length > 0 && value.every(item);
const amount: Rule = (value) => typeof value === "number" && value >= 0;
const positive: Rule = (value) => Number.isInteger(value) && Number(value) >= 1;
const status = oneOf("ok low exhausted");
const policy = oneOf("ending spend-first normal preserve avoid");
const probe: Rule = (value) =>
  value instanceof Map &&
  oneOf("claude codex antigravity")(value.get("kind") ?? null) &&
  [...value].every(
    ([key, item]) => ["kind", "config_dir", "codex_home"].includes(key) && text(item),
  );

const SHARED = { policy, status, window: scalar, resets_at: scalar, status_note: scalar };
const GROUP: Record<string, Rule> = {
  ...SHARED,
  name: text,
  models: list(text),
  used_percent: amount,
};
const PROVIDER: Record<string, Rule> = {
  id: text,
  plan: scalar,
  ...SHARED,
  probe,
  resets: scalar,
  renews: scalar,
  policy_note: scalar,
  manual_reset: (value) => typeof value === "boolean",
  service_tier: oneOf("default"),
  pay_per_use: (value) => typeof value === "boolean",
  budget_usd: (value) => typeof value === "number" && value > 0,
  budget_window: oneOf("monthly 5h 7d"),
  spent_usd: amount,
  observed_at: scalar,
  max_concurrent: positive,
  tpm_limit: positive,
  used_percent: amount,
  groups: (value) => Array.isArray(value) && value.every((group) => shaped(group, GROUP)),
  efforts: (value) =>
    list(oneOf("none low medium high xhigh max ultra"))(value) &&
    Array.isArray(value) &&
    new Set(value).size === value.length,
};

function shaped(value: YamlValue, rules: Record<string, Rule>): boolean {
  if (!(value instanceof Map)) return false;
  for (const [key, item] of value)
    if (!Object.hasOwn(rules, key) || rules[key]?.(item) !== true) return false;
  return true;
}

function within(value: YamlValue, example: YamlValue | undefined): boolean {
  if (typeof value === "boolean") return typeof example === "boolean";
  if (value instanceof Map && example instanceof Map)
    return [...value].every(([key, item]) => within(item, example.get(key)));
  return example !== undefined && isDeepStrictEqual(value, example);
}

const str = (value: YamlValue | undefined): string => (typeof value === "string" ? value : "");
const outside = pythonRegex("[^a-z0-9]+");
const slug = (value: YamlValue): string =>
  str(value)
    .toLowerCase()
    .split(outside)
    .filter((part) => part !== "")
    .join("-");

function separateGroups(groups: YamlValue, catalog: YamlMap): boolean {
  const names = new Set<string>();
  const models = new Set<string>();
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!(group instanceof Map)) return false;
    const name = slug(group.get("name") ?? "");
    if (name === "" || names.has(name)) return false;
    names.add(name);
    const own = group.get("models");
    const keys = (Array.isArray(own) ? own : []).map((raw) =>
      slug(resolveModel(catalog, raw)[0]?.get("id") ?? raw),
    );
    if (keys.some((key) => models.has(key))) return false;
    for (const key of keys) models.add(key);
  }
  return true;
}

function plainProvider(provider: YamlValue, catalog: YamlMap): boolean {
  if (!(provider instanceof Map) || !shaped(provider, PROVIDER)) return false;
  if (provider.get("pay_per_use") === true && provider.get("policy") !== "avoid") return false;
  return provider.has("id") && separateGroups(provider.get("groups") ?? [], catalog);
}

export function plainAssets(assets: YamlMap, example: YamlMap, catalog: YamlMap): boolean {
  const top = ["version", "updated", "preferences", "providers", "harnesses"];
  if (![...assets.keys()].every((key) => top.includes(key))) return false;
  const harnesses = assets.get("harnesses") ?? null;
  if (harnesses !== null && !isDeepStrictEqual(harnesses, new Map())) return false;
  const preferences = assets.get("preferences") ?? new Map<string, YamlValue>();
  if (!(preferences instanceof Map) || !within(preferences, example.get("preferences")))
    return false;
  const providers = assets.get("providers") ?? [];
  if (!Array.isArray(providers)) return false;
  const ids = providers.map((row) => (row instanceof Map ? slug(row.get("id") ?? "") : ""));
  return new Set(ids).size === ids.length && providers.every((row) => plainProvider(row, catalog));
}

export function freshCatalog(catalog: YamlMap, now: number): boolean {
  const versions = catalog.get("index_versions");
  if (!(versions instanceof Map)) return false;
  return [...versions.values()].every((version) => {
    const retrieved = version instanceof Map ? str(version.get("retrieved")) : "";
    // One day of margin covers the host's time zone.
    return (now - Date.parse(`${retrieved}T00:00:00Z`)) / 86_400_000 < 89;
  });
}
