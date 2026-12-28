// Observations whose normalized settings can use the existing verified receipt path.
// A file's unsupported adapter or payload is rejected before the receipt rows are scanned.
import { pyJsonLoads, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import type { YamlMap } from "../core/entry.ts";
import { providerQuirk, UNPROVEN } from "../host/quirks.ts";
import { openThread } from "../host/thread.ts";
import type { Catalog } from "../reviewer-selection/catalog.ts";
import { observedText } from "./observed-input.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { isRunId } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import {
  canonicalPool,
  type FileObservation,
  isStandardTier,
  readDispatchCatalog,
} from "./verdict-settings.ts";

type Args = ReturnType<typeof readArgs>;

const settingsFlags = ["--provider", "--model", "--effort", "--service-tier", "--executed-model"];
const effortOptions = ["effort", "reasoningEffort", "thought_level"];
const tierOptions = ["serviceTier", "fastMode"];

function text(value: PyJson | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !isAscii(value) || !isPrintable(value))
    deferNow("observed settings need Python: value text");
  return value;
}

function firstText(...values: (PyJson | undefined)[]): string | undefined {
  for (const value of values) {
    const shown = text(value);
    if (shown !== undefined && shown !== "") return shown;
  }
  return undefined;
}

function object(value: PyJson | undefined): PyObject | undefined {
  return value instanceof Map ? value : undefined;
}

/** A stated setting, stripped; undefined where Python's `_dispatch_value` reads none. */
function stated(value: PyJson | undefined): string | undefined {
  const clean = pyStrip(text(value) ?? "");
  return ["", "unknown", "unverified"].includes(clean.toLowerCase()) ? undefined : clean;
}

/** An absent provider is modelled; Python still looks a placeholder name up in the pool settings. */
function statedProvider(value: PyJson | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  return stated(value) ?? deferNow("observed settings need Python: missing required field");
}

function payload(path: string, cwd: string): PyObject {
  const data = observedText(path, cwd);
  let parsed: PyJson;
  try {
    parsed = pyJsonLoads(data, true);
  } catch {
    return deferNow("observed settings need Python: invalid json");
  }
  const raw = object(parsed) ?? deferNow("observed settings need Python: root not object");
  return raw.has("structuredContent")
    ? (object(raw.get("structuredContent")) ??
        deferNow("observed settings need Python: structuredContent not object"))
    : raw;
}

function optionsOf(value: PyJson | undefined): PyObject {
  if (value === undefined || value === null) return new Map();
  if (value instanceof Map) return value;
  if (!Array.isArray(value)) deferNow("observed settings need Python: options shape");
  const options = new Map<string, PyJson>();
  for (const entry of value as PyJson[]) {
    const option = object(entry) ?? deferNow("observed settings need Python: option entry");
    const id = option.get("id");
    if (typeof id !== "string" || options.has(id))
      deferNow("observed settings need Python: option id");
    options.set(id, option.get("value") ?? null);
  }
  return options;
}

function oneOption(options: PyObject, keys: string[]): string | undefined {
  const found = keys.filter((key) => options.has(key));
  if (found.length > 1) deferNow("observed settings need Python: multiple options");
  return found[0];
}

function effortKey(
  provider: string,
  canonical: string,
  pool: YamlMap | undefined,
): string | undefined {
  const explicit = pool?.get("effort_key");
  if (typeof explicit === "string" && pyStrip(explicit) !== "") return pyStrip(explicit);
  const prefixes = ["claudeAgent", "codex", "antigravity"];
  const index = prefixes.findIndex(
    (prefix) => provider.startsWith(prefix) || canonical.startsWith(prefix),
  );
  return effortOptions[index];
}

/**
 * The provider's pool and quirks. Without a provider Python takes the option keys from the payload
 * and judges a tier by the receipt's pool, so only "default", which the verdict proves, passes.
 */
function route(
  assets: YamlMap,
  provider: string | undefined,
  harness: string | undefined,
  catalog: Catalog,
) {
  if (provider === undefined) {
    const quirk = (field: string): unknown =>
      field === "standard_service_tiers" ? ["default"] : undefined;
    return { effort: undefined, quirk };
  }
  const [canonical, pool] = canonicalPool(assets, provider, harness);
  const quirk = (field: string): unknown => {
    const value = providerQuirk(catalog, pool, provider, canonical, field);
    if (value === UNPROVEN) deferNow("observed settings need Python: pool policy");
    return value;
  };
  return { effort: effortKey(provider, canonical, pool), quirk };
}

function defaultTier(
  value: PyJson | undefined,
  quirk: (field: string) => unknown,
): string | undefined {
  const clean = pyStrip(text(value) ?? "");
  if (["", "unknown", "unverified"].includes(clean.toLowerCase())) return undefined;
  const tier = clean.toLowerCase();
  const configured = quirk("standard_service_tiers");
  if (!isStandardTier(tier, configured))
    deferNow("observed settings need Python: non-standard tier");
  return "default";
}

function tierValue(
  raw: PyObject,
  options: PyObject,
  instance: string | undefined,
  quirk: (field: string) => unknown,
) {
  const configured = quirk("t3_tier_option");
  if (Array.isArray(configured) || configured instanceof Map)
    deferNow("observed settings need Python: t3_tier_option");
  const usage = object(raw.get("usage"));
  const direct = firstText(
    raw.get("effectiveServiceTier"),
    usage?.get("serviceTier"),
    raw.get("serviceTier"),
    raw.get("service_tier"),
  );
  if (direct !== undefined) return direct;
  if (configured !== undefined && configured !== null && typeof configured !== "string")
    deferNow("observed settings need Python: t3_tier_option");
  const speed =
    typeof configured === "string" && configured !== ""
      ? configured
      : oneOption(options, tierOptions);
  if (
    speed === undefined &&
    instance !== undefined &&
    pyStrip(instance) !== "" &&
    usage?.has("serviceTier") !== true &&
    !["effectiveServiceTier", "serviceTier", "service_tier"].some((key) => raw.has(key))
  )
    return "default";
  const value = speed === undefined ? undefined : options.get(speed);
  if (speed !== "fastMode") return value;
  return value === false ? "default" : value === true ? "fast" : undefined;
}

function t3(raw: PyObject, assets: YamlMap, catalog: Catalog): PyObject {
  const nested = object(raw.get("modelSelection"));
  const selection = nested !== undefined && nested.size > 0 ? nested : raw;
  const instance = firstText(selection.get("providerInstanceId"), selection.get("instanceId"));
  const provider = statedProvider(instance ?? raw.get("provider"));
  const { effort: poolEffort, quirk } = route(assets, provider, "t3", catalog);
  const options = optionsOf(selection.get("options"));
  const effort = poolEffort ?? oneOption(options, effortOptions);
  return new Map([
    ["provider", provider ?? null],
    ["model", selection.get("model") ?? null],
    [
      "effort",
      (effort !== undefined && options.has(effort) ? options.get(effort) : raw.get("effort")) ??
        null,
    ],
    ["service_tier", defaultTier(tierValue(raw, options, instance, quirk), quirk) ?? null],
    ["executed_model", firstText(raw.get("executedModel"), raw.get("executed_model")) ?? null],
    ["worker", firstText(raw.get("childThreadId"), raw.get("threadId")) ?? null],
    ["run", (raw.has("childRunId") ? raw.get("childRunId") : raw.get("runId")) ?? null],
  ]);
}

function observationBinding(
  args: Args,
  seen: PyObject,
): { run: string | undefined; worker: string | undefined } {
  const run = text(seen.get("run"));
  const supplied = flagValue(args, "--worker-run");
  const worker = text(seen.get("worker"));
  if (
    (run !== undefined && (!isRunId(run) || (supplied !== undefined && supplied !== run))) ||
    (run === undefined && supplied === undefined) ||
    (worker !== undefined && worker !== "" && !isRunId(worker))
  )
    deferNow("observed binding needs Python");
  return { run, worker: worker === "" ? undefined : worker };
}

/** Rewrite a supported observation into equivalent settings for the existing verdict. */
export function normalizeObserved(
  args: Args,
  env: DispatchEnv,
  assets: YamlMap,
  path: string,
): FileObservation | undefined {
  const file = flagValue(args, "--observed");
  if (file === undefined) return undefined;
  const vars = env.env ?? deferNow("observed settings need Python: no environment");
  const named = flagValue(args, "--harness") ?? vars.AGENT_ORCHESTRATION_HARNESS;
  if (named !== undefined && (pyStrip(named) !== named || !isRunId(named)))
    deferNow("observed settings need Python: harness name");
  const harness = named ?? openThread({ env: vars, cwd: env.cwd, assetsPath: path }).harness;
  const raw = payload(file, env.cwd);
  if (
    (harness === "codex" && raw.get("type") === "turn_context") ||
    (harness === "claude" && raw.get("type") === "assistant")
  )
    deferNow("observed settings need Python: raw transcript payload");
  const catalog = readDispatchCatalog(path);
  const seen = harness === "t3" ? t3(raw, assets, catalog) : raw;
  const { run, worker } = observationBinding(args, seen);
  const provider = statedProvider(seen.get("provider"));
  const { quirk } = route(assets, provider, harness, catalog);
  const model = stated(seen.get("model"));
  const effort = stated(seen.get("effort"));
  const tier =
    harness === "t3"
      ? text(seen.get("service_tier"))
      : defaultTier(seen.get("service_tier"), quirk);
  const executed = text(seen.get("executed_model"));
  if (run !== undefined) args.flags.set("--worker-run", run);
  [provider, model, effort, tier, executed].forEach((value, index) => {
    const key = settingsFlags[index];
    if (key !== undefined && value !== undefined) args.flags.set(key, value);
  });
  return { worker, catalog };
}

export function exclusiveObservation(args: Args): void {
  if (args.flags.has("--observed") && settingsFlags.some((name) => args.flags.has(name)))
    deferNow("observed settings need Python: exclusive flags");
}
