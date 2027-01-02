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
  truthy,
} from "../../reviewer-selection/entry.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { withoutPython } from "../shared/standalone.ts";
import { plainFollowups } from "./check-followups.ts";
import { approvalList, oneOf, plainPreferences, type Rule } from "./check-prefs.ts";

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

// Quota data is inspected for different purposes by check and select. Select can
// ignore a malformed reading that Python does not use, but must still inspect
// every member of a sampled window before accepting it.
type QuotaRule = { readonly check?: Rule; readonly select: Rule };
const same = (rule: Rule): QuotaRule => ({ check: rule, select: rule });
const scalarList: Rule = (value) => Array.isArray(value) && value.every(scalar);
const readingValue: Rule = (value) => scalar(value) || scalarList(value);
const timeForm = pythonRegex(
  String.raw`^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})?)?\Z`,
);
const nonDate = pythonRegex(String.raw`^(?:[A-Za-z _-]*|5[hH]|24[hH]|7[dD]|30[dD])\Z`);
const resetTime: Rule = (value) =>
  typeof value === "string"
    ? timeForm.test(value.trim()) || nonDate.test(value)
    : value === null || scalarList(value);

const READING = {
  window: { check: scalar, select: readingValue },
  resets_at: { check: scalar, select: resetTime },
  used_percent: { check: amount, select: readingValue },
} satisfies Record<string, QuotaRule>;
const WINDOW = {
  ...READING,
  used_percent: { check: scalar, select: readingValue },
  informational: same(bool),
  status: same(scalar),
  observed_at: { check: scalar, select: resetTime },
  spent_usd: same(amount),
} satisfies Record<string, QuotaRule>;

function quotaRules(
  fields: Readonly<Record<string, QuotaRule>>,
  mode: keyof QuotaRule,
): Record<string, Rule> {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, field]) => {
      const rule = field[mode];
      return rule === undefined ? [] : [[key, rule] as const];
    }),
  );
}

const checkWindow = quotaRules(WINDOW, "check");
const selectWindow = quotaRules(WINDOW, "select");
const windows: QuotaRule = {
  check: (value) => Array.isArray(value) && value.every((item) => shaped(item, checkWindow)),
  select: (value) =>
    Array.isArray(value)
      ? value.every((item) => scalar(item) || shaped(item, selectWindow))
      : scalar(value) || shaped(value, selectWindow),
};

const QUOTA = {
  ...READING,
  status_note: {
    check: scalar,
    select: (value) =>
      readingValue(value) || (value instanceof Map && [...value.values()].every(scalar)),
  },
  exhausted_until: { check: scalar, select: resetTime },
  windows,
  unparsed: { select: bool },
} satisfies Record<string, QuotaRule>;

const lockKey = pythonRegex(String.raw`^[ -~]+\Z`);
const MODEL_QUOTA = {
  exhausted_models: {
    check: (value) =>
      value instanceof Map &&
      [...value.values()].every(
        (time) => parseTime(time, { ms: 0, offsetMinutes: 0 }) !== undefined,
      ),
    select: (value) =>
      readingValue(value) ||
      (value instanceof Map &&
        [...value].every(([key, time]) => lockKey.test(key) && resetTime(time))),
  },
  unprobed: { check: bool, select: scalar },
} satisfies Record<string, QuotaRule>;

const SHARED = {
  status,
  window: QUOTA.window.check,
  resets_at: QUOTA.resets_at.check,
  status_note: QUOTA.status_note.check,
};
const GROUP: Record<string, Rule> = {
  ...SHARED,
  name: text,
  models: list(text),
  used_percent: QUOTA.used_percent.check,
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
  used_percent: QUOTA.used_percent.check,
  groups: (value) => Array.isArray(value) && value.every((group) => shaped(group, GROUP)),
  efforts,
};

function shaped(value: YamlValue, rules: Record<string, Rule>): boolean {
  if (!(value instanceof Map)) return false;
  for (const key of value.keys())
    if (!Object.hasOwn(rules, key) || rules[key]?.(value.get(key) ?? null) !== true) return false;
  return true;
}

const checkQuota = quotaRules(QUOTA, "check");
const CHECK_GROUP: Record<string, Rule> = {
  ...GROUP,
  ...checkQuota,
  ...quotaRules(MODEL_QUOTA, "check"),
  policy,
};
const anyValue: Rule = () => true;
const aliasList: Rule = (value) =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && PROVIDER_ID.test(item));
const selectAliases: Rule = aliasList;
const selectProbe: Rule = (value) => {
  if (!(value instanceof Map) || !value.has("home")) return true;
  return value.get("kind") === "antigravity" && text(value.get("home") ?? null);
};
const selectGroupQuota: Readonly<Record<string, QuotaRule>> = { ...QUOTA, ...MODEL_QUOTA };
const selectGroupItem: Rule = (value) => {
  if (!(value instanceof Map)) return true;
  if (truthy(value.get("name"))) {
    if (value.has("policy") && !policy(value.get("policy") ?? null)) return false;
    if (value.has("status") && !status(value.get("status") ?? null)) return false;
  }
  for (const key of value.keys()) {
    if (["name", "models", "policy", "status"].includes(key)) continue;
    if (!Object.hasOwn(selectGroupQuota, key)) return false;
    if (selectGroupQuota[key]?.select(value.get(key) ?? null) !== true) return false;
  }
  return true;
};
const selectGroups: Rule = (value) => !Array.isArray(value) || value.every(selectGroupItem);

const PROVIDER_CONFIG = {
  aliases: {
    check: list((value) => typeof value === "string" && PROVIDER_ID.test(value)),
    select: selectAliases,
  },
  effort_key: { check: text, select: anyValue },
  groups: {
    check: (value) => Array.isArray(value) && value.every((group) => shaped(group, CHECK_GROUP)),
    select: selectGroups,
  },
  manual_reset: { check: bool, select: anyValue },
  plan: { check: scalar, select: anyValue },
  policy_note: { check: scalar, select: anyValue },
  probe: {
    check: (value) => {
      if (!(value instanceof Map) || value.get("kind") !== "antigravity" || !value.has("home"))
        return probe(value);
      const rest = new Map([...value].filter(([key]) => key !== "home"));
      return probe(rest) && text(value.get("home") ?? null);
    },
    select: selectProbe,
  },
  resets: { check: scalar, select: anyValue },
} satisfies Record<string, QuotaRule>;

const serviceTier = oneOf("default fast fast-when-approved");
const CHECK_PROVIDER: Record<string, Rule> = {
  ...PROVIDER,
  ...checkQuota,
  ...quotaRules(PROVIDER_CONFIG, "check"),
  service_tier: serviceTier,
  model_efforts: (value) => value instanceof Map && [...value.values()].every(efforts),
};

/** Python treats null or an empty mapping at root `providers` as an empty list. */
export function isEmptyProviders(value: YamlValue): boolean {
  return value === null || (value instanceof Map && value.size === 0);
}

/** The closed reader keeps its own identity rules and uses the shared quota and config rules. */
export function selectProviderRules(): [string, Rule][] {
  return Object.entries(quotaRules({ ...QUOTA, ...PROVIDER_CONFIG }, "select"));
}

/** Shared provider service-tier rule for the closed assets reader (matches `CHECK_PROVIDER`). */
export function selectApprovalProviderRules(): [string, Rule][] {
  return [["service_tier", serviceTier]];
}

/** Shared approval list rules for the closed assets reader (matches `check-prefs.ts`). */
export function selectApprovalPreferenceRules(): [string, Rule][] {
  return [
    ["approved_emergency", approvalList],
    ["approved_fast", approvalList],
  ];
}

/** Check's structural view only. Ranking and policy keep the original quota data. */
export function selectQuotaProjection(scope: YamlMap, group: boolean): YamlMap | undefined {
  const quota: Readonly<Record<string, QuotaRule>> = group ? { ...QUOTA, ...MODEL_QUOTA } : QUOTA;
  let projected = scope;
  for (const key of scope.keys()) {
    if (!Object.hasOwn(quota, key)) continue;
    const value = scope.get(key) ?? null;
    const field = quota[key];
    // The full reader has already parsed the YAML with the check grammar.
    // Preserve values check supported before expanding its selection projection.
    const checkable = field?.check?.(value) === true;
    if (!checkable && field?.select(value) !== true) return undefined;
    const informational =
      key === "windows" &&
      Array.isArray(value) &&
      value.some((item) => item instanceof Map && item.has("informational"));
    if (informational || !checkable) {
      if (projected === scope) projected = new Map(scope);
      projected.delete(key);
    }
  }
  return projected;
}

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
function groupKeys(group: YamlMap, catalog: YamlMap, diagnostics = false): string[] {
  const models = group.get("models");
  return (Array.isArray(models) && models.length > 0 ? models : [group.get("name") ?? ""]).flatMap(
    (raw) => {
      const id = resolveModel(catalog, raw)[0]?.get("id");
      if (typeof id === "string") return [diagnostics ? id : slug(id)];
      const spellings = modelSpellings(str(raw), "/");
      return spellings
        .flatMap((spelling) => [norm(spelling), norm(modelSnapshotBase(spelling))])
        .filter(Boolean);
    },
  );
}

function separateGroups(groups: YamlValue, catalog: YamlMap, diagnostics: boolean): boolean {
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
      ...(diagnostics ? [] : groupKeys(group, catalog)),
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

function hasInformationalWindow(scope: YamlMap): boolean {
  return maps(scope.get("windows")).some((window) => window.has("informational"));
}

function maps(value: YamlValue | undefined): YamlMap[] {
  return Array.isArray(value) ? value.filter((row) => row instanceof Map) : [];
}

function plainProvider(provider: YamlMap, catalog: YamlMap, diagnostics: boolean): boolean {
  if (!diagnostics && [provider, ...maps(provider.get("groups"))].some(hasInformationalWindow))
    return false;
  if (!shaped(provider, CHECK_PROVIDER)) return false;
  // Keep this defer until configuredMetered handles empty models with Python's name fallback.
  if (provider.get("pay_per_use") === true && provider.get("policy") !== "avoid") return false;
  if (!cataloged(provider.get("model_efforts"), catalog)) return false;
  return provider.has("id") && separateGroups(provider.get("groups") ?? [], catalog, diagnostics);
}
export function plainAssets(
  assets: YamlMap,
  example: YamlMap,
  catalog: YamlMap,
  diagnostics = false,
): boolean {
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
    (new Set(ids).size === ids.length ||
      (diagnostics && pools.every((pool) => PROVIDER_ID.test(str(pool.get("id")))))) &&
    soleAliases(pools) &&
    pools.every((row) => plainProvider(row, catalog, diagnostics))
  );
}

const QUOTA_FIELDS = "status used_percent window windows exhausted_until resets_at".split(" ");
const hasReading = (group: YamlMap): boolean => QUOTA_FIELDS.some((key) => group.has(key));
const policyOnly = (group: YamlMap): boolean =>
  group.get("unprobed") === true || (group.has("policy") && !hasReading(group));

export function groupWarnings(assets: YamlMap, catalog: YamlMap, path: string): string[] {
  const providers = assets.get("providers");
  const notes: string[] = [];
  for (const pool of Array.isArray(providers) ? providers : []) {
    if (!(pool instanceof Map)) continue;
    const groups = pool.get("groups");
    if (!Array.isArray(groups)) continue;
    const active = groups.filter((group): group is YamlMap => {
      if (!(group instanceof Map)) return false;
      const locked = group.get("exhausted_models");
      return !(locked instanceof Map && locked.size > 0 && !hasReading(group));
    });
    const sampled = active.filter((group) => !policyOnly(group));
    for (const group of active.filter(policyOnly)) {
      const keys = groupKeys(group, catalog, true);
      for (const quota of sampled) {
        if (!groupKeys(quota, catalog, true).some((key) => keys.includes(key))) continue;
        if (!PRINTABLE.test(path)) deferNow("the assets path needs Python");
        notes.push(
          `${str(pool.get("id"))}: policy-only group ${pyRepr(str(group.get("name")))} overlaps probed group ${pyRepr(str(quota.get("name")))} by model name or alias; ` +
            `move a global avoid to preferences.models.avoid or remove the overlapping spellings from the policy-only group in ${path}`,
        );
      }
    }
  }
  return notes;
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

// Slice 3 field rules shared by the closed assets reader and the full-select check projection.
// `check` still validates `followups` via `plainFollowups` (needs catalog) and preferences via
// `plainPreferences`. Untracked `select` matches Python's `_read_assets(validate=True)` tolerance
// while leaving undated follow-up maps to `datedFollowups` and unknown keys to defer.
type AssetsFieldRule = { readonly check?: Rule; readonly select: Rule };
const tolerantSelect: Rule = () => true;
const selectFollowups: Rule = (value) =>
  value === null || typeof value === "string" || value instanceof Map || Array.isArray(value);

const SELECT_ROOT_FIELDS: Readonly<Record<string, AssetsFieldRule>> = {
  followups: { select: selectFollowups },
};

const SELECT_PREFERENCE_FIELDS: Readonly<Record<string, AssetsFieldRule>> = {
  board: { select: tolerantSelect },
  exhausted_threshold: { select: tolerantSelect },
  fleet: { select: tolerantSelect },
  ledger: { select: tolerantSelect },
  new_conversations: { select: tolerantSelect },
  retro: { select: tolerantSelect },
  supervision: { select: tolerantSelect },
  tick: { select: tolerantSelect },
  ui_fallback: { select: tolerantSelect },
};

function selectModeRules(fields: Readonly<Record<string, AssetsFieldRule>>): [string, Rule][] {
  return Object.entries(fields).map(([key, field]) => [key, field.select]);
}

/** Root field rules in `select` mode for the closed assets reader. */
export function selectRootRules(): [string, Rule][] {
  return selectModeRules(SELECT_ROOT_FIELDS);
}

/** `preferences` rule for the closed assets reader: non-maps match Python's `_preference_value`. */
export function selectPreferencesRule(known: ReadonlyMap<string, Rule>): Rule {
  const shared = new Map(selectModeRules(SELECT_PREFERENCE_FIELDS));
  return (value) =>
    !(value instanceof Map) ||
    [...value].every(([key, item]) => (shared.get(key) ?? known.get(key))?.(item) === true);
}

/** Project slice-3 fields out of the check-only view without altering `host.assets`. */
export function selectPreferenceProjection(assets: YamlMap): YamlMap {
  let projected = assets;
  const followups = assets.get("followups");
  if (Array.isArray(followups) && followups.some((entry) => !(entry instanceof Map))) {
    const kept: YamlValue[] = [];
    for (const entry of followups) if (entry instanceof Map) kept.push(entry);
    if (projected === assets) projected = new Map(assets);
    projected.set("followups", kept);
  }
  if (!assets.has("preferences")) return projected;
  const preferences = assets.get("preferences");
  if (!(preferences instanceof Map)) {
    if (projected === assets) projected = new Map(assets);
    projected.delete("preferences");
    return projected;
  }
  const read = new Map<string, YamlValue>();
  preferences.forEach((value, key) => {
    if (
      !Object.hasOwn(SELECT_PREFERENCE_FIELDS, key) ||
      SELECT_PREFERENCE_FIELDS[key]?.select(value) !== true
    )
      read.set(key, value);
  });
  if (read.size !== preferences.size) {
    if (projected === assets) projected = new Map(assets);
    projected.set("preferences", read);
  }
  return projected;
}
