// Observations whose normalized settings can use the existing verified receipt path.
// A file's unsupported adapter or payload is rejected before the receipt rows are scanned.
import { existsSync } from "node:fs";

import { pyJsonLoads, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import type { YamlMap } from "../core/entry.ts";
import { providerQuirk, UNPROVEN } from "../host/quirks.ts";
import { openThread } from "../host/thread.ts";
import { observedText } from "./observed-input.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { type Accepted, isRunId } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import {
  canonicalPool,
  type FileObservation,
  isStandardTier,
  readDispatchCatalog,
} from "./verdict-settings.ts";

type Catalog = FileObservation["catalog"];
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

function required(value: PyJson | undefined): string {
  const clean = pyStrip(text(value) ?? "");
  if (["", "unknown", "unverified"].includes(clean.toLowerCase()))
    deferNow("observed settings need Python: missing required field");
  return clean;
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

function quirks(provider: string, canonical: string, pool: YamlMap | undefined, catalog: Catalog) {
  return (field: string): unknown => {
    const value = providerQuirk(catalog, pool, provider, canonical, field);
    if (value === UNPROVEN) deferNow("observed settings need Python: pool policy");
    return value;
  };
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
  const provider = required(instance ?? raw.get("provider"));
  const [canonical, pool] = canonicalPool(assets, provider, "t3");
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
    ["service_tier", defaultTier(tierValue(raw, options, instance, quirk), quirk) ?? null],
    ["executed_model", firstText(raw.get("executedModel"), raw.get("executed_model")) ?? null],
    ["worker", firstText(raw.get("childThreadId"), raw.get("threadId")) ?? null],
    ["run", (raw.has("childRunId") ? raw.get("childRunId") : raw.get("runId")) ?? null],
  ]);
}

function observationBinding(args: Args, seen: PyObject) {
  const run = text(seen.get("run"));
  const supplied = flagValue(args, "--worker-run");
  if ((run !== undefined && !isRunId(run)) || (supplied !== undefined && !isRunId(supplied)))
    deferNow("observed binding needs Python");
  const thread = text(seen.get("worker"));
  const worker = thread === "" ? undefined : thread;
  return { run, supplied, worker };
}

function observedSettings(seen: PyObject, worker: string | undefined, firstBinding: boolean) {
  const executed = text(seen.get("executed_model"));
  const model = firstBinding
    ? required(seen.get("model") ?? executed)
    : required(seen.get("model"));
  const omitWorker = worker !== undefined && !isRunId(worker);
  const effort =
    firstBinding && !omitWorker && executed === undefined
      ? text(seen.get("effort"))
      : required(seen.get("effort"));
  const relaxed =
    omitWorker ||
    (seen.get("model") ?? null) === null ||
    ["", "unknown", "unverified"].includes(pyStrip(effort ?? "").toLowerCase());
  return { executed, model, effort, omitWorker, relaxed };
}

/** Rewrite a supported observation into equivalent settings for the existing verdict. */
export function normalizeObserved(
  args: Args,
  env: DispatchEnv,
  assets: YamlMap,
  path: string,
  firstBinding = false,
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
  const { run, supplied, worker } = observationBinding(args, seen);
  const provider = required(seen.get("provider"));
  const [canonical, pool] = canonicalPool(assets, provider, harness);
  const { executed, model, effort, omitWorker, relaxed } = observedSettings(
    seen,
    worker,
    firstBinding,
  );
  const tier =
    harness === "t3"
      ? text(seen.get("service_tier"))
      : defaultTier(seen.get("service_tier"), quirks(provider, canonical, pool, catalog));
  if (omitWorker && (!firstBinding || tier === undefined))
    deferNow("observed binding needs Python");
  if (run !== undefined) args.flags.set("--worker-run", run);
  [provider, model, effort, tier, executed].forEach((value, index) => {
    const key = settingsFlags[index];
    if (key !== undefined && value !== undefined) args.flags.set(key, value);
  });
  return { worker: omitWorker ? undefined : worker, catalog, run, supplied, relaxed };
}

export function exclusiveObservation(args: Args): void {
  if (args.flags.has("--observed") && settingsFlags.some((name) => args.flags.has(name)))
    deferNow("observed settings need Python: exclusive flags");
}

function isFinalReviewReceipt(found: Accepted): boolean {
  const { role, base, head } = found.row;
  return (
    role === "reviewer" &&
    typeof base === "string" &&
    base !== "" &&
    typeof head === "string" &&
    head !== ""
  );
}

export function requireBinding(
  found: Accepted,
  file: FileObservation | undefined,
  inferred: boolean,
): void {
  if (!existsSync(found.view.real)) deferNow("no active ledger");
  if (file?.relaxed === true && found.selectCount !== 0) deferNow("observed binding needs Python");
  if (
    inferred &&
    file?.run === undefined &&
    found.bound === undefined &&
    !isFinalReviewReceipt(found)
  )
    deferNow("observed binding needs Python");
}
