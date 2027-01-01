// The closed assets.yaml shape, with no ledger, that `select` ranks without Python.
import { lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { selectPreferencesRule, selectRootRules } from "../commands/ops/check-data.ts";
import {
  parseYaml,
  splitLines,
  strip,
  stripComment,
  unquoted,
  type YamlMap,
  type YamlValue,
} from "../core/yaml.ts";
import { openPolicy } from "../host/policy.ts";
import { HARNESS_ID, PROVIDER_ID, pythonOutputIsUtf8 } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { readRegularFile } from "../regular-file.ts";
import { unreadableGroups } from "../reviewer-selection/policy.ts";
import { selectJournal } from "./select-journal.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const unsupported = pythonRegex(String.raw`[\x00-\x1f\x7f]|[^\x00-\x7f\p{L}\p{M}\p{P}\p{S}]`);
const printable = pythonRegex(String.raw`^[ -~]*\Z`);
const poolId = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]*\Z`);
const instant = pythonRegex(String.raw`^20\d\d-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d\+00:00\Z`);

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];

type Check = (value: YamlValue) => boolean;

const oneOf =
  (...choices: YamlValue[]): Check =>
  (value) =>
    choices.includes(value);
// Only updated is opaque. Names and model spellings are matched or printed by Python.
const prose: Check = (value) => typeof value === "string" && strip(value) !== "";
const text: Check = (value) =>
  typeof value === "string" && printable.test(value) && strip(value) !== "";
const stamp: Check = (value) => typeof value === "string" && instant.test(value);
const listOf =
  (item: Check): Check =>
  (value) =>
    Array.isArray(value) && value.length > 0 && value.every(item);
const mapOf =
  (item: Check): Check =>
  (value) =>
    value instanceof Map && [...value].every(([key, v]) => printable.test(key) && item(v));

function shaped(spec: ReadonlyMap<string, Check>, required: readonly string[] = []): Check {
  return (value) => {
    if (!(value instanceof Map) || required.some((key) => !value.has(key))) return false;
    return [...value].every(([key, item]) => spec.get(key)?.(item) === true);
  };
}

const status = oneOf("ok", "low", "exhausted");
const policy = oneOf("ending", "spend-first", "normal", "preserve", "avoid");
const floor: Check = (v) => typeof v === "number" && v >= 0 && v <= 2147483647;

const rounds: Check = (v) =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 2147483647;

const closedGroup = shaped(
  new Map([
    ["name", text],
    ["models", listOf(text)],
    ["policy", policy],
    ["status", status],
    ["exhausted_until", stamp],
    ["exhausted_models", mapOf(stamp)],
  ]),
  ["name", "models"],
);
const effortList: Check = (v) =>
  listOf(oneOf(...EFFORTS))(v) && (v as YamlValue[]).every((e, i, all) => all.indexOf(e) === i);
const modelEfforts: Check = (v) =>
  v instanceof Map && [...v].every(([mid, list]) => text(mid) && effortList(list));
const provider = shaped(
  new Map([
    ["id", (value: YamlValue) => typeof value === "string" && poolId.test(value)],
    ["status", status],
    ["policy", policy],
    ["pay_per_use", oneOf(true, false)],
    ["efforts", effortList],
    ["model_efforts", modelEfforts],
    ["exhausted_until", stamp],
    ["groups", listOf(closedGroup)],
  ]),
  ["id", "status"],
);
const avoidList: Check = (value) => Array.isArray(value) && value.every(text);
const CLOSED_PREFERENCES = new Map<string, Check>([
  ["tier_floors", shaped(new Map(["T1", "T2", "T3", "T4"].map((tier) => [tier, floor])))],
  ["below_tier", oneOf("stage", "wait", "proceed")],
  ["pay_per_use", oneOf("never", "ask")],
  ["models", shaped(new Map([["avoid", avoidList]]))],
  ["selection", shaped(new Map([["calibration", oneOf("off", "advisory", "auto", "on")]]))],
]);
const ASSETS = shaped(
  new Map([
    ["version", oneOf(1)],
    ["updated", prose],
    ["providers", listOf(provider)],
    ...selectRootRules(),
    ["preferences", selectPreferencesRule(CLOSED_PREFERENCES)],
  ]),
);

export function assetsDocument(source: string): YamlMap {
  for (const raw of splitLines(source.startsWith("\ufeff") ? source.slice(1) : source)) {
    const line = stripComment(raw);
    if (unsupported.test(line) || unquoted(line).some((i) => "\\&*!|>%?".includes(line[i] ?? "")))
      deferNow("assets text form");
  }
  const assets = parseYaml(source, {
    number: (raw) => {
      // 640 is the smallest configurable Python integer digit limit.
      // Python prints integral floats with .0 and uses exponents below 1e-4.
      if (
        raw.length > 640 ||
        (raw.includes(".") && (Number(raw) < 0.0001 || String(Number(raw)) !== raw))
      )
        deferNow("assets text form");
    },
    discarded: () => deferNow("assets key form"),
  });
  if (!(assets instanceof Map)) deferNow("assets shape");
  return assets;
}

// An item's cap reads `review` and `dispatch-check` reads `dispatch`.
const ITEM_ONLY: ReadonlyMap<string, Check> = new Map([
  ["dispatch", shaped(new Map([["verify", oneOf("check", "off")]]))],
  ["review", shaped(new Map([["max_rounds", rounds]]))],
]);

/** The assets as a ranking with no item reads them: without the preferences it never looks at. */
export function withoutItemPreferences(assets: YamlMap): YamlMap {
  const preferences = assets.get("preferences");
  if (!(preferences instanceof Map)) return assets;
  const read = new Map<string, YamlValue>();
  preferences.forEach((value, key) => {
    if (ITEM_ONLY.get(key)?.(value) !== true) read.set(key, value);
  });
  return new Map(assets).set("preferences", read);
}

export function requireClosedAssets(assets: YamlMap): void {
  if (!ASSETS(assets)) deferNow("assets shape");
}

function requireReading(item: YamlValue): void {
  if (!(item instanceof Map)) return;
  const used = item.get("used_percent");
  if (used !== undefined && (typeof used !== "number" || used < 0 || used > 100))
    deferNow("assets shape");
  if (item.has("observed_at") && typeof item.get("observed_at") !== "string")
    deferNow("assets shape");
}

function projectPoolAliases(pool: YamlMap, harness: string): YamlMap {
  const aliases = pool.get("aliases");
  if (!(aliases instanceof Map) || harness === "") return pool;
  const all: YamlValue[] = [];
  for (const scope of aliases.keys()) {
    const names = aliases.get(scope);
    const list = typeof names === "string" ? [names] : names;
    if (!HARNESS_ID.test(scope) || !Array.isArray(list)) deferNow("provider aliases by harness");
    for (const name of list) {
      if (typeof name !== "string" || !PROVIDER_ID.test(name)) deferNow("invalid provider alias");
      all.push(name);
    }
  }
  const projected = new Map(pool);
  if (all.length > 0) projected.set("aliases", all);
  else projected.delete("aliases");
  return projected;
}

/** Project harness-scoped provider aliases for check validation, leaving unscoped maps to defer. */
export function projectScopedAliases(assets: YamlMap, harness: string): YamlMap {
  const pools = assets.get("providers");
  if (!Array.isArray(pools)) return assets;
  return new Map(assets).set(
    "providers",
    pools.map((pool) => (pool instanceof Map ? projectPoolAliases(pool, harness) : pool)),
  );
}

/** Why Python's candidate scan excludes a pool whose policy cannot be read. */
export function unreadableOffer(pool: YamlMap): "groups" | "policy" | undefined {
  if (unreadableGroups(pool)) return "groups";
  if (pool.has("policy") && typeof pool.get("policy") !== "string") return "policy";
  return undefined;
}

// Check expects cleaner groups than select. Preserve the readable fields for check, then
// give ranking the original map so it can skip offers with Python's diagnostic.
function checkableGroups(projected: YamlMap, groups: YamlValue | undefined): void {
  if (!Array.isArray(groups)) {
    projected.delete("groups");
    return;
  }
  const checkable: YamlValue[] = [];
  for (const group of groups) {
    if (!(group instanceof Map)) continue;
    const models = group.get("models");
    if (
      models === undefined ||
      (Array.isArray(models) && models.every((model) => typeof model === "string"))
    ) {
      checkable.push(group);
      continue;
    }
    const copy: YamlMap = new Map();
    group.forEach((value, key) => {
      if (key !== "models") copy.set(key, value);
    });
    checkable.push(copy);
  }
  projected.set("groups", checkable);
}

// Project only for check: ranking still sees the unmodified pool and its metered policy.
function checkedPool(pool: YamlValue, harness: string, selectParity: boolean): YamlValue {
  if (!(pool instanceof Map)) return pool;
  if (!selectParity && pool.get("manual_reset") === true) deferNow("assets shape");
  const projected = new Map(projectPoolAliases(pool, harness));
  if (typeof pool.get("unprobed") === "boolean") projected.delete("unprobed");
  if (selectParity) {
    if (unreadableGroups(pool)) checkableGroups(projected, pool.get("groups"));
    if (pool.has("policy") && typeof pool.get("policy") !== "string") projected.delete("policy");
  }
  if (pool.get("pay_per_use") === true && !projected.has("policy"))
    projected.set("policy", "avoid");
  return projected;
}

function requireGroup(item: YamlValue, utf8: boolean): void {
  if (!(item instanceof Map)) return;
  requireReading(item);
  const windows = item.get("windows");
  if (Array.isArray(windows)) windows.forEach(requireReading);
  const until = item.get("exhausted_until");
  if (typeof until === "string" && !until.includes("T")) deferNow("assets shape");
  // With an explicit model list the group name is a display label, not a model lookup.
  const name = item.get("name") ?? null;
  if (item.has("name") && !text(name) && !(utf8 && item.has("models") && prose(name)))
    deferNow("assets shape");
  if (item.has("models") && !listOf(text)(item.get("models") ?? null)) deferNow("assets shape");
}

function withoutFastApprovals(preferences: YamlMap): YamlMap {
  const copy: YamlMap = new Map();
  preferences.forEach((value, key) => {
    if (key !== "approved_fast") copy.set(key, value);
  });
  return copy;
}

export function requireRankScalars(
  assets: YamlMap,
  harness: string,
  env: RoutingEnv["env"],
  selectParity = false,
): YamlMap {
  const prefs = assets.get("preferences");
  const floors = prefs instanceof Map ? prefs.get("tier_floors") : undefined;
  if (floors instanceof Map)
    for (const value of floors.values()) {
      if (!floor(value)) deferNow("assets shape");
      if (typeof value === "number" && value > 0 && value < 0.0001) deferNow("assets text form");
    }
  const pools = assets.get("providers");
  const utf8 = pythonOutputIsUtf8(env);
  const checked = new Map(assets);
  if (Array.isArray(pools)) {
    const projected = selectParity ? pools.map((pool) => checkedPool(pool, harness, true)) : pools;
    for (const item of projected) {
      if (!(item instanceof Map)) continue;
      const groups = item.get("groups");
      for (const group of [item, ...(Array.isArray(groups) ? groups : [])])
        requireGroup(group, utf8);
    }
    checked.set(
      "providers",
      selectParity ? projected : pools.map((pool) => checkedPool(pool, harness, false)),
    );
  }
  // The untracked select ranker evaluates these grants against the actual call.
  if (selectParity && prefs instanceof Map && prefs.has("approved_fast"))
    checked.set("preferences", withoutFastApprovals(prefs));
  return checked;
}

/** Ranking reads the aliases of the selected harness. The check projection validates all scopes. */
export function rankAliases(assets: YamlMap, harness: string): YamlMap {
  const pools = assets.get("providers");
  if (!harness || !Array.isArray(pools)) return assets;
  const scoped = pools.map((pool) => {
    const aliases = pool instanceof Map ? pool.get("aliases") : undefined;
    if (!(pool instanceof Map) || !(aliases instanceof Map)) return pool;
    const copy = new Map(pool);
    const active = aliases.get(harness);
    if (active === undefined || (Array.isArray(active) && active.length === 0))
      copy.delete("aliases");
    else copy.set("aliases", typeof active === "string" ? [active] : active);
    return copy;
  });
  return new Map(assets).set("providers", scoped);
}

/** Whether assets.yaml exists in any form; only a clean ENOENT proves it does not. */
export function assetsPresent(env: RoutingEnv): boolean {
  try {
    return lstatSync(resolve(env.cwd, env.assetsPath), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

export class UnreadableRepositoryPolicy extends Error {
  constructor() {
    super("repository policy cannot be read");
  }
}

function policyFile(path: string): "dangling" | "absent" | "readable" | "unreadable" {
  let bytes: Buffer;
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return "absent";
    const info = statSync(path, { throwIfNoEntry: false });
    if (info === undefined) return "dangling";
    if (!info.isFile() || (info.mode & 0o444) === 0) return "unreadable";
    bytes = readRegularFile(path);
  } catch {
    return "unreadable";
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Python parses repository policy with replacement characters.
    deferNow("repository policy cannot be read");
  }
  return "readable";
}

export function requireReadablePolicy(root: string): void {
  const primary = policyFile(join(root, ".agents/orchestration.md"));
  if (primary === "dangling") deferNow("repository policy cannot be read");
  if (primary === "unreadable") throw new UnreadableRepositoryPolicy();
  const fallback = policyFile(join(root, "AGENTS.md"));
  if (fallback === "dangling") deferNow("repository policy cannot be read");
  if (fallback !== "unreadable") return;
  // With a primary policy, Python only consults AGENTS.md for a duplicate-policy warning.
  if (primary === "readable") deferNow("repository policy cannot be read");
  throw new UnreadableRepositoryPolicy();
}

/** The active ledger or any file of its history: Python reads them all. */
export const hasLedger = (dir: string): boolean =>
  readdirSync(dir).some((name) => name.startsWith("ledger"));

function readAssets(path: string): YamlMap {
  const { journal, read } = selectJournal();
  let source: string | undefined;
  try {
    source = read(path, Number.MAX_SAFE_INTEGER);
  } catch {
    return deferNow("assets cannot be read");
  }
  if (source === undefined) return deferNow("assets cannot be read");
  const assets = assetsDocument(source);
  requireClosedAssets(assets);
  if (!journal.verify()) deferNow("assets changed during the probe");
  return assets;
}

/** assets.yaml in the closed shape; with no ledger beside it unless the caller reads that. */
export function plainAssets(env: RoutingEnv, readsLedger = false): YamlMap {
  const given = env.assetsPath;
  if (given.endsWith("/") || given.split("/").includes("..")) deferNow("assets path form");
  if (!readsLedger && hasLedger(dirname(resolve(env.cwd, given))))
    deferNow("ledger history needs Python");
  // A `..` after a symlink makes the textual cwd name another directory than Python's.
  if (env.cwd.split("/").includes("..")) deferNow("working directory form");
  return readAssets(resolve(env.cwd, given));
}

/** @public Python reads the policy of the working directory's checkout even under `--repo-dir`: one it
 * cannot read stops it, and a `Board` block changes what the plans say. */
export function requirePlainPolicy(root: string): void {
  requireReadablePolicy(root);
  let board: boolean;
  try {
    board = openPolicy(root).fields.has("Board");
  } catch {
    return deferNow("repository policy cannot be read");
  }
  if (board) deferNow("repository policy overrides Board options");
}
