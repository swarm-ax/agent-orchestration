// What `check` derives from a `catalog.local.yaml`: the merged catalog it validates and the lines it
// prints for it. Every error or warning Python has about the merge defers, except the one an added
// model draws by default: it is excluded from same-family review until the user vouches for it.
import { resolve } from "node:path";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { catalogModels, routed, truthy } from "../../reviewer-selection/catalog.ts";
import { family, loadCatalog, norm, parseTime } from "../../reviewer-selection/entry.ts";
import { deferNow } from "../selection/types.ts";
import type { Rule } from "./check-prefs.ts";
import { plainMapping } from "./check-yaml.ts";
import { readIfPresent, skillFile } from "./files.ts";

const CAP = 10;
const KEYS = new Set<unknown>([
  "version",
  "updated",
  "index_versions",
  "emergency_efforts",
  "models",
  "scores", // Python merges no such key, and reads nothing from it.
]);
const NAME = pythonRegex(String.raw`^[!-~](?:[ -~]*[!-~])?\Z`);
const displayName = pythonRegex(String.raw`^[!-~\p{L}](?:[ -~\p{L}]*[!-~\p{L}])?\Z`);
const DATE = pythonRegex(String.raw`^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}\Z`);
const TIER_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z`);
const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
const PRICES = ["uncached_input_tokens", "cached_input_tokens", "output_tokens"];

const named: Rule = (value) => typeof value === "string" && NAME.test(value);
const oneOf =
  (...all: YamlValue[]): Rule =>
  (value) =>
    all.includes(value);
const listOf =
  (item: Rule): Rule =>
  (value) =>
    Array.isArray(value) && value.every(item);
const str = (value: YamlValue | undefined): string => (typeof value === "string" ? value : "");
const rate: Rule = (value) => typeof value === "number" && value >= 0 && value < 2 ** 53;

const REQUIRED = ["id", "name", "family", "cost", "rating"];
const FIELDS: Record<string, Rule> = {
  id: named,
  name: named,
  family: named,
  cost: oneOf("cheap", "normal", "expensive", "emergency"),
  rating: oneOf("rated", "estimated", "unrated"),
  aliases: (value) => value === null || (truthy(value) && listOf(named)(value)),
  service_tiers: listOf(oneOf("default", "fast", "ultrafast")),
  context_window: (value) =>
    Number.isInteger(value) && Number(value) > 0 && Number(value) < 2 ** 31,
  usage_usd_per_million: (value) =>
    value instanceof Map &&
    PRICES.every((key) => value.has(key)) &&
    [...value].every(
      ([key, item]) => [...PRICES, "cache_write_input_tokens"].includes(key) && rate(item),
    ),
  prior_epoch: (value) => calendar(value) !== undefined,
  coordinator: (value) => value === null || typeof value === "boolean",
  replaces: named,
};

/** `epoch_date`: the UTC midnight of a `YYYY-MM-DD` date that exists. */
function calendar(value: YamlValue | undefined): number | undefined {
  if (typeof value !== "string" || !DATE.test(value)) return undefined;
  const at = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(value) ? at : undefined;
}

function validFields(model: YamlMap): boolean {
  for (const [key, rule] of Object.entries(FIELDS)) {
    // An unvouched display name never enters the ASCII vouching comparison.
    if (
      key === "name" &&
      model.get("_review_vouched") !== true &&
      displayName.test(str(model.get(key)))
    )
      continue;
    if (model.has(key) && !rule(model.get(key) ?? null)) return false;
  }
  return true;
}

/** `_catalog_model_errors` finds nothing, and no hygiene warning names the model. */
function plainModel(model: YamlMap, versions: YamlValue | undefined, now: number): boolean {
  if (!REQUIRED.every((key) => model.has(key))) return false;
  if (!validFields(model)) return false;
  if (model.get("pay_per_use") === true && !model.has("usage_usd_per_million")) return false;
  const [rating, scores, source] = ["rating", "scores", "source"].map((key) => model.get(key));
  if (rating === "estimated")
    return (
      scores instanceof Map &&
      scores.size > 0 &&
      [...scores.values()].every((score) => typeof score === "number")
    );
  if (rating !== "rated") return true;
  if (!truthy(scores) || typeof source !== "string" || !(versions instanceof Map)) return false;
  if (!versions.has(source)) return false;
  const meta = versions.get(source);
  if (!(meta instanceof Map)) return true;
  const retrieved = calendar(meta.get("retrieved"));
  // A day short of the default `catalog.stale_days`, whatever the local zone.
  return retrieved !== undefined && now < retrieved + 89 * 86_400_000;
}

/** `_catalog_lineage_errors`: each `replaces` names another model, and no chain loops. */
function plainLineage(models: readonly YamlMap[]): boolean {
  const byId = new Map(models.map((model) => [model.get("id"), model]));
  return models.every((start) => {
    if (!start.has("replaces")) return true;
    if (norm(str(start.get("replaces"))) === norm(str(start.get("id")))) return false;
    const seen = new Set<YamlMap>();
    let at: YamlMap | undefined = start;
    for (; at?.has("replaces") === true; at = byId.get(at.get("replaces") ?? null)) {
      if (seen.has(at) || !byId.has(at.get("replaces") ?? null)) return false;
      seen.add(at);
    }
    return true;
  });
}

/** `contained(a, b)` of names already proven ASCII: whole words of one run inside the other's. */
function contained(left: YamlMap, right: YamlMap): boolean {
  const spellings = (model: YamlMap): string[] => {
    const names = [norm(str(model.get("id")))];
    const aliases = model.get("aliases");
    if (Array.isArray(aliases)) for (const alias of aliases) names.push(norm(str(alias)));
    return names.filter((name) => name !== "");
  };
  return spellings(left).some((x) =>
    spellings(right).some((y) => `-${x}-`.includes(`-${y}-`) || `-${y}-`.includes(`-${x}-`)),
  );
}

/** `warn_vouching` draws no line for this entry beyond the count of excluded ones. */
function quietVouching(model: YamlMap, models: readonly YamlMap[]): boolean {
  const vouched = model.get("_review_vouched") === true;
  if (
    model.has("review_distinct") &&
    (typeof model.get("review_distinct") !== "boolean" || routed(model))
  )
    return false;
  return (
    !vouched ||
    models.every(
      (other) =>
        other === model ||
        other.get("_review_vouched") !== true ||
        family(other) !== family(model) ||
        !contained(model, other),
    )
  );
}

export const baseLineage = (catalog: YamlMap, full: boolean): string[] =>
  lineageLines(catalogModels(catalog), full);

function lineageLines(models: readonly YamlMap[], full: boolean): string[] {
  const items = models
    .filter((model) => model.has("replaces"))
    .map((model) => [str(model.get("id")), str(model.get("replaces"))] as const)
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([id, old]) => `${id} replaces ${old}`);
  if (full) return items.map((item) => `[note] catalog lineage: ${item}`);
  if (items.length === 0) return [];
  const more =
    items.length > CAP ? [`… ${String(items.length - CAP)} more (rerun with --full)`] : [];
  return [`note: catalog lineage: ${[...items.slice(0, CAP), ...more].join(", ")}`];
}

export type LocalCatalog = {
  catalog: YamlMap;
  ids: string[];
  warnings: string[];
  lineage: string[];
};

function plainQuirks(quirks: YamlValue): boolean {
  if (!(quirks instanceof Map)) return false;
  return [...quirks].every(([key, values]) => {
    if (!PROVIDER_ID.test(key) || !(values instanceof Map)) return false;
    const mult = values.get("fast_quota_multiplier");
    const tiers = values.get("standard_service_tiers");
    const option = values.get("t3_tier_option");
    if (
      values.has("fast_quota_multiplier") &&
      (typeof mult !== "number" || !Number.isFinite(mult) || mult <= 0)
    )
      return false;
    if (
      values.has("standard_service_tiers") &&
      (!Array.isArray(tiers) ||
        !tiers.every((tier) => typeof tier === "string" && TIER_ID.test(tier)))
    )
      return false;
    return !values.has("t3_tier_option") || (typeof option === "string" && TIER_ID.test(option));
  });
}

const SAFE_LITERAL = pythonRegex(String.raw`^[A-Za-z0-9_ -]\Z`);
const SAFE_CLASS_BODY = pythonRegex(String.raw`^[A-Za-z0-9_ :-]+\Z`);

/** Conservative subset of regex syntax where JS and Python agree without warnings. */
function isSafeRefusalRegex(pattern: string): boolean {
  let depth = 0;
  let atom = false;
  for (let i = 0; i < pattern.length;) {
    const ch = pattern[i] ?? "";
    if (ch === "\\") {
      if (pattern[i + 1] !== "b") return false;
      atom = false;
      i += 2;
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end <= i + 1) return false;
      const body = pattern.slice(i + 1, end);
      if (body.includes("--") || !SAFE_CLASS_BODY.test(body)) return false;
      atom = true;
      i = end + 1;
    } else if (ch === "(") {
      if (pattern.startsWith("(?:", i)) i += 3;
      else if (pattern.startsWith("(?i:", i)) i += 4;
      else return false;
      depth += 1;
      atom = false;
    } else if (ch === ")") {
      if (depth === 0) return false;
      depth -= 1;
      atom = true;
      i += 1;
    } else if (ch === "|") {
      atom = false;
      i += 1;
    } else if (ch === "?") {
      if (!atom) return false;
      atom = false;
      i += 1;
    } else if (SAFE_LITERAL.test(ch)) {
      atom = true;
      i += 1;
    } else {
      return false;
    }
  }
  return depth === 0;
}

function plainRefusalPatterns(patterns: YamlValue): boolean {
  if (!(patterns instanceof Map)) return false;
  return [...patterns].every(([key, list]) => {
    if (key !== "*" && !RUN_ID.test(key)) return false;
    if (!Array.isArray(list) || list.length === 0) return false;
    return list.every((item) => {
      if (typeof item !== "string" || item.trim() === "" || !isSafeRefusalRegex(item)) return false;
      try {
        pythonRegex(item);
        return true;
      } catch {
        return false;
      }
    });
  });
}

/** `_catalog_quirk_errors` finds nothing on `quirks` or refusal pattern tables. */
export function plainCatalogRules(catalog: YamlMap): boolean {
  if (catalog.has("quirks") && !plainQuirks(catalog.get("quirks") ?? null)) return false;
  for (const key of ["refusal_patterns", "refusal_text_patterns"])
    if (catalog.has(key) && !plainRefusalPatterns(catalog.get(key) ?? null)) return false;
  return true;
}

/** Every `index_versions` entry has a valid `retrieved` date within the default stale window. */
export function catalogFresh(catalog: YamlMap, now: number): boolean {
  const versions = catalog.get("index_versions");
  if (!(versions instanceof Map)) return true;
  for (const meta of versions.values()) {
    if (!(meta instanceof Map)) continue;
    const retrieved = calendar(meta.get("retrieved"));
    if (retrieved === undefined || now >= retrieved + 89 * 86_400_000) return false;
  }
  return true;
}

/** Base catalog validation matching `_catalog_quirk_errors`, `_catalog_model_errors`, and lineage. */
export function plainBaseCatalog(catalog: YamlMap, now: number): boolean {
  if (!plainCatalogRules(catalog)) return false;
  if (catalog.has("models") && !Array.isArray(catalog.get("models"))) return false;
  const raw = catalog.get("models");
  const models: YamlMap[] = [];
  const ids = new Set<unknown>();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!(item instanceof Map)) return false;
    if (ids.has(item.get("id"))) return false;
    ids.add(item.get("id"));
    models.push(item);
  }
  const versions = catalog.get("index_versions");
  return models.every((model) => plainModel(model, versions, now)) && plainLineage(models);
}

/** `get_now(iso_arg)`: parsed ISO timestamp, or `fallback` when absent or unparseable. */
export function parseCheckNow(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const parsed = parseTime(raw, {
    ms: fallback,
    offsetMinutes: -new Date(fallback).getTimezoneOffset(),
  });
  return parsed ?? fallback;
}

/** The catalog merged with the file beside `assets`, or undefined when there is none. */
export function localCatalog(
  assets: string,
  now: number,
  full: boolean,
  max: number,
  read = readIfPresent,
  hasOffers = false,
  catalogPath = skillFile("catalog.yaml"),
): LocalCatalog | undefined {
  const absolute = resolve(assets);
  const text = read(resolve(absolute, "../catalog.local.yaml"), max);
  if (text === undefined) return undefined;
  const local = plainMapping(text, true);
  if (![...local.keys()].every((key) => KEYS.has(key))) deferNow("local catalog keys need Python");
  const entries = catalogModels(local);
  const catalog = loadCatalog(catalogPath, absolute, () => text);
  const models = catalogModels(catalog);
  const mergedIds = new Set(models.map((model) => model.get("id")));
  const versions = catalog.get("index_versions");
  if (
    mergedIds.size < models.length ||
    !models.every((model) => plainModel(model, versions, now)) ||
    !plainLineage(models)
  )
    deferNow("the merged catalog needs Python's report");
  const ids = new Set(entries.map((model) => norm(str(model.get("id")))));
  if (ids.size < entries.length) deferNow("a repeated local model needs Python");
  const mine = models.filter((model) => ids.has(norm(str(model.get("id")))));
  if (!mine.every((model) => quietVouching(model, models))) deferNow("a vouching warning");
  // `_review_vouched` marks every bundled entry, so only a bundled coordinator can be overridden.
  const coordinators = new Set(
    models.filter((model) => model.get("coordinator") === true).map((model) => model.get("id")),
  );
  if (
    entries.some(
      (model) => model.get("coordinator") === false && coordinators.has(model.get("id") ?? null),
    )
  )
    deferNow("a coordinator override warning");
  const excluded = mine.filter((model) => model.get("_review_vouched") !== true);
  if (
    hasOffers &&
    excluded.some(
      (model) =>
        model.get("rating") !== "unrated" &&
        models.some(
          (other) =>
            other !== model && other.get("rating") !== "unrated" && family(model) === family(other),
        ),
    )
  )
    deferNow("availability-dependent same-family vouching needs Python");
  const warning =
    `warning: ${String(excluded.length)} local ${excluded.length === 1 ? "entry" : "entries"} excluded from ` +
    "same-family review; only the user vouches. Use a different family" +
    (hasOffers ? "" : " or run orch.py check --available <provider:model,...>");
  return {
    catalog,
    ids: entries.map((model) => str(model.get("id"))),
    warnings: excluded.length > 0 ? [warning] : [],
    lineage: lineageLines(models, full),
  };
}
