import { createHash } from "node:crypto";
import * as fs from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { deferNow } from "../selection/types.ts";
import { readIfPresent, skillFile } from "./files.ts";
import { finish, words } from "./result.ts";
import { metric, stampOf, type Obj, type Observation } from "./usage-codex.ts";
import type { ThreadAttr } from "./usage-store.ts";

export type SessionRow = {
  key: string;
  body: Record<string, unknown>;
  usedMapping?: boolean;
  isUnknown?: boolean;
};
export type Source = "claude" | "codex";
export const USAGE_METRICS = words(
  "input_tokens output_tokens cached_input_tokens cache_write_input_tokens duration_ms context_input_tokens context_cached_input_tokens",
);
const RUN = pythonRegex(String.raw`^[A-Za-z0-9._:/-]{1,200}\Z`);
export const MODEL = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}\Z`);
/** The YAML reader folds `1234.0` into an integer, unlike Python: only `: 1234` on one line passes. */
const ODD_WINDOW = pythonRegex(
  String.raw`context_window(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?:[,}\]#\r\n]|\Z))`,
);

const ASCII = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const PROVIDER = pythonRegex(String.raw`^[A-Za-z0-9._/-]{1,200}\Z`);
const DRIVER = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z`);

export type UsageObservation = Observation & {
  provider?: unknown;
  driver?: unknown;
  requested?: unknown;
};

const validText = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === "string" && pattern.test(value) ? value : undefined;

function readLocal(path: string): string | undefined {
  // Opening a FIFO would use up the writer that Python still needs.
  if (fs.statSync(path, { throwIfNoEntry: false })?.isFile() === false)
    deferNow("the local catalog needs Python");
  const text = readIfPresent(path, 1 << 20);
  if (text !== undefined && ODD_WINDOW.test(text))
    deferNow("this context_window form needs Python");
  return text?.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

type Lookup = (model: string) => models.CatalogModel | undefined;

/** `_usage_model_resolver`: the catalog is loaded only when a model has to be looked up. */
export function lookupIn(assets: string, catalog = skillFile("catalog.yaml")): Lookup {
  let resolve: models.Resolve | undefined;
  const load = (): models.Resolve =>
    models.resolver(models.loadCatalog(catalog, assets, readLocal));
  return (model) => {
    resolve ??= load();
    return resolve(model, true, true)[0];
  };
}

const field = (value: number | undefined): Obj =>
  value === undefined ? { provenance: "unknown" } : { value, provenance: "observed" };

function tierFields(seen: Observation, thread?: unknown): Obj {
  if (typeof seen.tier !== "string") return {};
  if (!ASCII.test(seen.tier) || seen.tier.length > 200) return deferNow("a tier needs Python");
  const tier = seen.tier.trim();
  if (tier === "") return {};
  const started = stampOf(seen.started);
  const identity = thread !== undefined && thread !== "" ? thread : seen.thread;
  const tierThread = typeof identity === "string" && RUN.test(identity) ? identity : undefined;
  return {
    service_tier: tier,
    ...(started === undefined ? {} : { tier_observed_at: started.iso }),
    ...(tierThread === undefined ? {} : { tier_thread: tierThread }),
  };
}

const PRICE_KEYS: readonly string[] = [
  "uncached_input_tokens",
  "cached_input_tokens",
  "output_tokens",
];
const CACHE_WRITE_KEY = "cache_write_input_tokens";
const MAX_RATE = 2 ** 63 - 1;

function isValidRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_RATE;
}

function validPrices(value: unknown): value is ReadonlyMap<string, number> {
  if (!(value instanceof Map)) return false;
  if (!PRICE_KEYS.every((key) => value.has(key))) return false;
  return [...value].every(
    ([key, rate]) =>
      typeof key === "string" &&
      (PRICE_KEYS.includes(key) || key === CACHE_WRITE_KEY) &&
      isValidRate(rate),
  );
}

function metricValue(usage: Obj, key: string): number | undefined {
  const entry = usage[key];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  return metric((entry as Obj).value);
}

/** `_cost`: USD estimate from catalog `usage_usd_per_million`, or `undefined` if incomplete/invalid. */
function costOf(usage: Obj, prices: unknown): number | undefined {
  if (!validPrices(prices)) return undefined;
  const total = metricValue(usage, "input_tokens");
  const cached = metricValue(usage, "cached_input_tokens");
  if (total === undefined || cached === undefined || cached > total) return undefined;
  const keys = prices.has(CACHE_WRITE_KEY) ? [...PRICE_KEYS, CACHE_WRITE_KEY] : PRICE_KEYS;
  let usd = 0;
  for (const key of keys) {
    const rate = prices.get(key);
    if (rate === undefined) return undefined;
    const count = key === "uncached_input_tokens" ? total - cached : metricValue(usage, key);
    if (count === undefined) return undefined;
    usd += (count / 1_000_000) * rate;
  }
  if (!isValidRate(usd)) return undefined;
  return Math.abs(usd) < 1e20 ? Number(usd.toFixed(12)) : usd;
}

function buildUsage(
  seen: Observation,
  model: string | undefined,
  lookup: Lookup,
  estimates: Readonly<Record<string, number>> = {},
): Obj {
  const metrics = { ...seen.metrics };
  for (const [total, cached] of [
    ["input_tokens", "cached_input_tokens"],
    ["context_input_tokens", "context_cached_input_tokens"],
  ] as const) {
    if ((metrics[cached] ?? 0) > (metrics[total] ?? Infinity)) metrics[cached] = undefined;
    if (
      (metrics[cached] ?? estimates[cached] ?? 0) > (metrics[total] ?? estimates[total] ?? Infinity)
    )
      finish(1, ["action: pass compatible estimates: cached input must fit within total input"]);
  }
  const listed = model === undefined ? undefined : lookup(model);
  const window = metric(listed?.get("context_window"), 1);
  const usage: Obj = Object.fromEntries(
    USAGE_METRICS.map((name) => [
      name,
      metrics[name] === undefined && estimates[name] !== undefined
        ? { value: estimates[name], provenance: "estimated" }
        : field(metrics[name]),
    ]),
  );
  const seenWindow = seen.window ?? window;
  const from = seen.window === undefined ? "catalog" : "harness";
  usage.context_window =
    seenWindow === undefined ? field(seenWindow) : { ...field(seenWindow), source: from };
  const usd = costOf(usage, listed?.get("usage_usd_per_million"));
  usage.usd = usd === undefined ? field(undefined) : { value: usd, provenance: "estimated" };
  return usage;
}

const PRINTABLE_UNICODE = pythonRegex(String.raw`^[\p{L}\p{M}\p{N}\p{P}\p{S} ]+\Z`);

function threadKeyOf(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  if (!PRINTABLE_UNICODE.test(value)) return undefined;
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function orchestratorFields(role: string, attr: ThreadAttr | undefined, identity: unknown): Obj {
  if (role !== "orchestrator") return {};
  const tk = threadKeyOf(identity);
  return {
    ...(tk === undefined ? {} : { thread_key: tk }),
    ...(attr?.repo === undefined || attr.repo === "" ? {} : { repo: attr.repo }),
  };
}

export function entryOf(
  source: Source | "t3" | "manual",
  run: string,
  seen: UsageObservation,
  lookup: Lookup,
  attr?: ThreadAttr,
  usedMapping = false,
  thread?: unknown,
  single?: { model: string | undefined; estimates: Readonly<Record<string, number>> },
): SessionRow {
  const role =
    attr?.role !== undefined && attr.role !== "unknown"
      ? attr.role
      : seen.orchestrator === true && seen.sidechain !== true
        ? "orchestrator"
        : "unknown";
  const model = validText(seen.model, MODEL) ?? single?.model;
  const usage = buildUsage(seen, model, lookup, single?.estimates);
  const tier = tierFields(seen, thread);
  const key = createHash("sha256").update(`["${source}", "${run}"]`).digest("hex");
  const hasTier = Object.hasOwn(tier, "service_tier");
  const body = {
    event: "usage",
    run_key: key,
    source,
    role,
    usage,
    ...tier,
    ...(hasTier && source === "t3"
      ? {
          provider: validText(seen.provider, PROVIDER),
          provider_driver: validText(seen.driver, DRIVER),
        }
      : {}),
    ...orchestratorFields(role, attr, thread ?? seen.thread),
    ref: attr?.ref,
    model,
    requested_model: validText(seen.requested, MODEL),
    observed_at: stampOf(seen.ended)?.iso,
    // `_native_usage_provider`: without configured providers the source names the only pool.
    ...(hasTier && source !== "t3" ? { provider: source } : {}),
  };
  return { key, body, usedMapping, isUnknown: role === "unknown" && attr?.ref === undefined };
}
