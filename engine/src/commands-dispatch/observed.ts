// File observations whose normalized settings can use the existing verified receipt path.
// Read and reject unsupported adapters and payloads before scanning receipt rows.
import { pyJsonLoads, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import { fromCwd, readBounded, textOf } from "../commands/ops/files.ts";
import type { YamlMap } from "../core/entry.ts";
import { openThread } from "../host/thread.ts";
import type { Catalog } from "../reviewer-selection/catalog.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { isRunId } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { canonicalPool, type FileObservation, readDispatchCatalog } from "./verdict-settings.ts";

type Args = ReturnType<typeof readArgs>;

const LIMIT = 256 * 1024;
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

function required(value: PyJson | undefined): string {
  const clean = pyStrip(text(value) ?? "");
  if (["", "unknown", "unverified"].includes(clean.toLowerCase()))
    deferNow("observed settings need Python: missing required field");
  return clean;
}

function fileObject(path: string, cwd: string): PyObject {
  if (path === "-" || path.startsWith("~") || path.includes("\0")) deferNow("observed or resumed");
  const data = textOf(readBounded(fromCwd(cwd, path), LIMIT), LIMIT);
  if (data === undefined) deferNow("observed or resumed");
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

function family(id: string): string | undefined {
  const name = id.toLowerCase();
  if (name.includes("claude") || name.includes("anthropic")) return "anthropic";
  if (name.includes("codex") || name.includes("openai")) return "openai";
  if (name === "antigravity" || name.includes("gemini") || name.includes("google")) return "google";
  return undefined;
}

function quirks(provider: string, canonical: string, pool: YamlMap | undefined, catalog: Catalog) {
  // The plain provider inference. Custom probe backends and grouped policies belong to Python.
  if (
    pool?.has("probe") === true ||
    pool?.has("groups") === true ||
    pool?.has("family") === true ||
    (pool?.get("policy") ?? "normal") === "avoid" ||
    pool?.get("pay_per_use") === true
  )
    deferNow("observed settings need Python: pool policy");
  const poolId = (pool === undefined ? provider : canonical).toLowerCase();
  const backend = ["claude", "codex", "antigravity"].includes(poolId) ? poolId : undefined;
  const table = catalog.get("quirks");
  const keys = [
    provider,
    canonical,
    backend,
    family(backend ?? ""),
    family(pool === undefined ? provider : canonical),
  ];
  return (field: string): unknown => {
    for (const key of keys) {
      if (key === undefined || !(table instanceof Map)) continue;
      const entry = table.get(key);
      if (entry instanceof Map && entry.has(field)) return entry.get(field);
    }
    return undefined;
  };
}

function defaultTier(value: PyJson | undefined, quirk: (field: string) => unknown): string {
  const tier = required(value).toLowerCase();
  const configured = quirk("standard_service_tiers");
  const standard = Array.isArray(configured) ? configured : ["default", "standard", "auto"];
  if (!standard.some((name: unknown) => typeof name === "string" && name.toLowerCase() === tier))
    deferNow("observed settings need Python: non-standard tier");
  return "default";
}

function tierValue(
  raw: PyObject,
  options: PyObject,
  instance: string | undefined,
  quirk: (field: string) => unknown,
) {
  const usage = object(raw.get("usage"));
  const direct = firstText(
    raw.get("effectiveServiceTier"),
    usage?.get("serviceTier"),
    raw.get("serviceTier"),
    raw.get("service_tier"),
  );
  if (direct !== undefined) return direct;
  const configured = quirk("t3_tier_option");
  if (
    configured !== undefined &&
    configured !== null &&
    configured !== "" &&
    (typeof configured !== "string" || !tierOptions.includes(configured))
  )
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
  const provider = required(instance ?? raw.get("provider"));
  const [canonical, pool] = canonicalPool(assets, provider);
  const quirk = quirks(provider, canonical, pool, catalog);
  const options = optionsOf(selection.get("options"));
  const effort = effortKey(provider, canonical, pool) ?? oneOption(options, effortOptions);
  return new Map([
    ["provider", provider],
    ["model", selection.get("model") ?? null],
    [
      "effort",
      (effort !== undefined && options.has(effort) ? options.get(effort) : raw.get("effort")) ??
        null,
    ],
    ["service_tier", defaultTier(tierValue(raw, options, instance, quirk), quirk)],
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

/** Rewrite a supported file observation into equivalent settings for the existing verdict. */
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
  const raw = fileObject(file, env.cwd);
  if (
    (harness === "codex" && raw.get("type") === "turn_context") ||
    (harness === "claude" && raw.get("type") === "assistant")
  )
    deferNow("observed settings need Python: raw transcript payload");
  const catalog = readDispatchCatalog(path);
  const seen = harness === "t3" ? t3(raw, assets, catalog) : raw;
  const { run, worker } = observationBinding(args, seen);
  const provider = required(seen.get("provider"));
  const [canonical, pool] = canonicalPool(assets, provider);
  const model = required(seen.get("model"));
  const effort = required(seen.get("effort"));
  const tier =
    harness === "t3"
      ? "default"
      : defaultTier(seen.get("service_tier"), quirks(provider, canonical, pool, catalog));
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
