export { escalationPreferences } from "./check-escalation.ts";

import { isDeepStrictEqual } from "node:util";

import { preference, pyRepr } from "../../core/entry.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  modelSnapshotBase,
  modelSpellings,
  norm,
  parseTime,
  resolveModel,
} from "../../reviewer-selection/entry.ts";
import { handled, type SelectionResult } from "../selection/types.ts";
import { withoutPython } from "../shared/standalone.ts";
import { plainFollowups } from "./check-followups.ts";
import { oneOf, plainPreferences, type Rule } from "./check-prefs.ts";

const scalar: Rule = (value) => !(value instanceof Map) && !Array.isArray(value);
const text: Rule = (value) => typeof value === "string" && value.trim() !== "";
const list =
  (item: Rule): Rule =>
  (value) =>
    Array.isArray(value) && value.length > 0 && value.every(item);
const amount: Rule = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const positive: Rule = (value) => Number.isInteger(value) && Number(value) >= 1;
const status = oneOf("ok low exhausted");
const policy = oneOf("ending spend-first normal preserve avoid");
const bool: Rule = (value) => typeof value === "boolean";
const probe: Rule = (value) =>
  value instanceof Map &&
  oneOf("claude codex antigravity")(value.get("kind") ?? null) &&
  [...value].every(
    ([key, item]) => ["kind", "config_dir", "codex_home"].includes(key) && text(item),
  );
const efforts: Rule = (value) =>
  list(oneOf("none low medium high xhigh max ultra"))(value) &&
  Array.isArray(value) &&
  new Set(value).size === value.length;

const SHARED = { status, window: scalar, resets_at: scalar, status_note: scalar };
const GROUP: Record<string, Rule> = {
  ...SHARED,
  name: text,
  models: list(text),
  used_percent: amount,
};
const PROVIDER: Record<string, Rule> = {
  id: text,
  plan: scalar,
  policy,
  ...SHARED,
  probe,
  resets: scalar,
  renews: scalar,
  policy_note: scalar,
  manual_reset: bool,
  service_tier: oneOf("default"),
  pay_per_use: bool,
  budget_usd: (value) => amount(value) && value !== 0,
  budget_window: oneOf("monthly 5h 7d"),
  spent_usd: amount,
  observed_at: scalar,
  max_concurrent: positive,
  tpm_limit: positive,
  used_percent: amount,
  groups: (value) => Array.isArray(value) && value.every((group) => shaped(group, GROUP)),
  efforts,
};

function shaped(value: YamlValue, rules: Record<string, Rule>): boolean {
  if (!(value instanceof Map)) return false;
  for (const key of value.keys())
    if (!Object.hasOwn(rules, key) || rules[key]?.(value.get(key) ?? null) !== true) return false;
  return true;
}

// What `check` alone also prints nothing for. `history` weighs tiers and warnings, so it keeps the
// shorter tables above.
const WINDOW: Record<string, Rule> = {
  window: scalar,
  status: scalar,
  used_percent: scalar,
  resets_at: scalar,
  observed_at: scalar,
  spent_usd: amount,
};
const WINDOWED: Record<string, Rule> = {
  windows: (value) => Array.isArray(value) && value.every((window) => shaped(window, WINDOW)),
  exhausted_until: scalar,
};
// Only whether Python can read the time matters here, so the clock and its zone do not.
const locks: Rule = (value) =>
  value instanceof Map &&
  [...value.values()].every((time) => parseTime(time, { ms: 0, offsetMinutes: 0 }) !== undefined);
const CHECK_GROUP: Record<string, Rule> = {
  ...GROUP,
  ...WINDOWED,
  policy,
  exhausted_models: locks,
  unprobed: bool,
};
const CHECK_PROVIDER: Record<string, Rule> = {
  ...PROVIDER,
  ...WINDOWED,
  aliases: list((value) => typeof value === "string" && PROVIDER_ID.test(value)),
  effort_key: text,
  service_tier: oneOf("default fast fast-when-approved"),
  model_efforts: (value) => value instanceof Map && [...value.values()].every(efforts),
  groups: (value) => Array.isArray(value) && value.every((group) => shaped(group, CHECK_GROUP)),
  probe: (value) => {
    if (!(value instanceof Map) || value.get("kind") !== "antigravity" || !value.has("home"))
      return probe(value);
    const rest = new Map([...value].filter(([key]) => key !== "home"));
    return probe(rest) && text(value.get("home") ?? null);
  },
};

/** A provider Python has no diagnostic for; a key outside the list is not proven silent. */
export const plainPool = (value: YamlValue): boolean => shaped(value, PROVIDER);

const str = (value: YamlValue | undefined): string => (typeof value === "string" ? value : "");
const outside = pythonRegex("[^a-z0-9]+");
const slug = (value: YamlValue): string =>
  str(value)
    .toLowerCase()
    .split(outside)
    .filter((part) => part !== "")
    .join("-");

/** `group_model_names`' keys as `model_policy_notes` compares them: the model, or its pending keys. */
function groupKeys(group: YamlMap, catalog: YamlMap): string[] {
  const models = group.get("models");
  return (Array.isArray(models) ? models : [group.get("name") ?? ""]).flatMap((raw) => {
    const id = resolveModel(catalog, raw)[0]?.get("id");
    if (id !== undefined) return [slug(id)];
    const spellings = modelSpellings(str(raw), "/");
    return spellings.flatMap((spelling) => [norm(spelling), norm(modelSnapshotBase(spelling))]);
  });
}

function separateGroups(groups: YamlValue, catalog: YamlMap): boolean {
  const names = new Set<string>();
  const models = new Set<string>();
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!(group instanceof Map)) return false;
    const name = slug(group.get("name") ?? "");
    if (name === "" || names.has(name)) return false;
    names.add(name);
    // The harness note compares the written names, so they count beside the catalog ones.
    const written = group.get("models");
    const keys = [
      ...groupKeys(group, catalog),
      ...(Array.isArray(written) ? written.map(slug) : []),
    ];
    if (keys.some((key) => models.has(key))) return false;
    for (const key of keys) models.add(key);
  }
  return true;
}

/** Each `model_efforts` entry names one catalog model, and no model has two. */
function cataloged(entries: YamlValue | undefined, catalog: YamlMap): boolean {
  if (!(entries instanceof Map)) return true;
  const ids = [...entries.keys()].map((key) => resolveModel(catalog, key)[0]?.get("id"));
  return !ids.includes(undefined) && new Set(ids).size === ids.length;
}

/** No alias leads to a second pool, whether another pool lists it or has it as its ID. */
function soleAliases(pools: readonly YamlMap[]): boolean {
  const owners = new Map<string, number>();
  const ids = pools.map((pool) => str(pool.get("id")));
  for (const [at, pool] of pools.entries()) {
    const aliases = pool.get("aliases");
    for (const raw of Array.isArray(aliases) ? aliases : []) {
      // Python folds case; only for these IDs is lowercasing the same fold.
      if (!ids.every((id) => PROVIDER_ID.test(id))) return false;
      const alias = str(raw).toLowerCase();
      const own = ids.findIndex((id) => id.toLowerCase() === alias);
      if ((own !== -1 && own !== at) || (owners.get(alias) ?? at) !== at) return false;
      owners.set(alias, at);
    }
  }
  return true;
}

function plainProvider(provider: YamlMap, catalog: YamlMap): boolean {
  if (!shaped(provider, CHECK_PROVIDER)) return false;
  // Keep this defer until configuredMetered handles empty models with Python's name fallback.
  if (provider.get("pay_per_use") === true && provider.get("policy") !== "avoid") return false;
  if (!cataloged(provider.get("model_efforts"), catalog)) return false;
  return provider.has("id") && separateGroups(provider.get("groups") ?? [], catalog);
}
export function plainAssets(assets: YamlMap, example: YamlMap, catalog: YamlMap): boolean {
  const top = ["version", "updated", "preferences", "providers", "harnesses", "followups"];
  if (![...assets.keys()].every((key) => top.includes(key))) return false;
  if (!isDeepStrictEqual(assets.get("harnesses") ?? new Map<string, YamlValue>(), new Map()))
    return false;
  if (!plainFollowups(assets.get("followups"), catalog)) return false;
  const preferences = assets.get("preferences") ?? new Map<string, YamlValue>();
  if (!(preferences instanceof Map) || !plainPreferences(preferences, example.get("preferences")))
    return false;
  const providers = assets.get("providers") ?? [];
  if (!Array.isArray(providers)) return false;
  const pools = providers.filter((row) => row instanceof Map);
  if (pools.length !== providers.length) return false;
  const ids = pools.map((row) => slug(row.get("id") ?? ""));
  return (
    new Set(ids).size === ids.length &&
    soleAliases(pools) &&
    pools.every((row) => plainProvider(row, catalog))
  );
}

const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);

export function rejected(flag: string, bad: string): SelectionResult {
  const expected =
    flag === "--previous-discovery"
      ? "a readable discovery JSON file"
      : "comma-separated <provider>:<model-id> pairs, or @<readable file>";
  const shown = PRINTABLE.test(bad) ? bad : pyRepr(bad);
  return handled(1, [
    `error: ${flag} file ${shown}${bad.endsWith(")") ? "" : " is not readable"}`,
    `error: 1 problem(s); action: fix ${flag} (${expected}) and rerun check`,
  ]);
}

/** Without Python, configured transfers are the reason a hold has to name. */
export function transferring(assets: YamlMap): boolean {
  const transfers = withoutPython() ? preference(assets, "review.repo_transfers") : undefined;
  return transfers instanceof Map && transfers.size > 0;
}
