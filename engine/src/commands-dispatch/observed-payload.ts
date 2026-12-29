// `harness.dispatch_observation`: one run observation as the settings Python reads from it.
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import { pyTruthy } from "../commands/landing/forge/py-value.ts";
import type { YamlMap } from "../core/entry.ts";
import { providerQuirk, UNPROVEN } from "../host/quirks.ts";
import { isAscii, isPrintable, pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";
import { canonicalPool, type FileObservation } from "./verdict-settings.ts";

type Catalog = FileObservation["catalog"];
type Pool = { id: string; canonical: string; pool: YamlMap | undefined };

const effortOptions = ["effort", "reasoningEffort", "thought_level"];
const tierOptions = ["serviceTier", "fastMode"];

/** `_map`: anything but an object reads as an empty one. */
const mapOf = (value: PyJson | undefined): PyObject =>
  value instanceof Map ? value : new Map<string, PyJson>();

/** `a or b or …`: the first truthy value, else the last one. */
function either(...values: (PyJson | undefined)[]): PyJson {
  return values.find((value) => pyTruthy(value ?? null)) ?? values.at(-1) ?? null;
}

/** `_dispatch_value`: a setting Python reads, or `undefined` for one it reports as missing. */
export function setting(value: PyJson | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!isAscii(value)) deferNow("observed settings need Python: value text");
  const clean = pyStrip(value);
  return isPrintable(value) && !["", "unknown", "unverified"].includes(clean.toLowerCase())
    ? clean
    : undefined;
}

function optionsOf(value: PyJson | undefined): PyObject {
  if (!Array.isArray(value)) return mapOf(value);
  const options = new Map<string, PyJson>();
  for (const entry of value as PyJson[]) {
    const option = mapOf(entry);
    const id = option.get("id");
    if (typeof id === "string") options.set(id, option.get("value") ?? null);
  }
  return options;
}

function onlyOption(options: PyObject, keys: string[]): string | undefined {
  const found = keys.filter((key) => options.has(key));
  return found.length === 1 ? found[0] : undefined;
}

function effortKey({ id, canonical, pool }: Pool): string | undefined {
  const explicit = pool?.get("effort_key");
  if (typeof explicit === "string" && pyStrip(explicit) !== "") return pyStrip(explicit);
  const prefixes = ["claudeAgent", "codex", "antigravity"];
  return effortOptions[
    prefixes.findIndex((prefix) => id.startsWith(prefix) || canonical.startsWith(prefix))
  ];
}

function tierKey({ id, canonical, pool }: Pool, catalog: Catalog): string | undefined {
  const value: unknown = providerQuirk(catalog, pool, id, canonical, "t3_tier_option");
  if (value === UNPROVEN) deferNow("observed settings need Python: pool policy");
  if (value !== undefined && value !== null && typeof value !== "string")
    deferNow("observed settings need Python: t3_tier_option");
  return value === null || value === "" ? undefined : value;
}

function t3Tier(
  raw: PyObject,
  options: PyObject,
  instance: PyJson,
  configured: string | undefined,
): PyJson {
  const speed = configured ?? onlyOption(options, tierOptions);
  let tier: PyJson = (speed === undefined ? undefined : options.get(speed)) ?? null;
  if (speed === "fastMode") tier = typeof tier === "boolean" ? (tier ? "fast" : "default") : null;
  const usage = mapOf(raw.get("usage"));
  const named = ["effectiveServiceTier", "serviceTier", "service_tier"];
  const silent =
    speed === undefined &&
    !tierOptions.some((key) => options.has(key)) &&
    !usage.has("serviceTier") &&
    !named.some((key) => raw.has(key));
  if (silent && typeof instance === "string" && pyStrip(instance) !== "") tier = "default";
  return either(
    raw.get("effectiveServiceTier"),
    usage.get("serviceTier"),
    raw.get("serviceTier"),
    raw.get("service_tier"),
    tier,
  );
}

function t3(raw: PyObject, assets: YamlMap, catalog: Catalog): PyObject {
  const nested = mapOf(raw.get("modelSelection"));
  const selection = nested.size > 0 ? nested : raw;
  const instance = either(selection.get("providerInstanceId"), selection.get("instanceId"));
  let provider = either(instance, raw.get("provider"));
  let named: Pool | undefined;
  if (typeof provider === "string") {
    if (!isAscii(provider)) deferNow("observed settings need Python: value text");
    // Python strips the T3 provider before it compares it; every other value it reads as written.
    const id = pyStrip(provider);
    provider = id;
    const [canonical, pool] = canonicalPool(assets, id, "t3");
    named = { id, canonical, pool };
  }
  const options = optionsOf(selection.get("options"));
  const effort =
    (named === undefined ? undefined : effortKey(named)) ?? onlyOption(options, effortOptions);
  const configured = named === undefined ? undefined : tierKey(named, catalog);
  return new Map<string, PyJson>([
    ["provider", provider],
    ["model", selection.get("model") ?? null],
    [
      "effort",
      (effort !== undefined && options.has(effort) ? options.get(effort) : raw.get("effort")) ??
        null,
    ],
    ["service_tier", t3Tier(raw, options, instance, configured)],
    ["executed_model", either(raw.get("executedModel"), raw.get("executed_model"))],
    ["worker", either(raw.get("childThreadId"), raw.get("threadId"))],
    ["run", (raw.has("childRunId") ? raw.get("childRunId") : raw.get("runId")) ?? null],
  ]);
}

/** The settings of `data` under the harness that reported it. */
export function dispatchObservation(
  harness: string | undefined,
  data: PyObject,
  assets: YamlMap,
  catalog: Catalog,
): PyObject {
  const raw = data.has("structuredContent") ? mapOf(data.get("structuredContent")) : data;
  if (harness === "t3") return t3(raw, assets, catalog);
  const message = mapOf(raw.get("message"));
  if (harness === "claude" && raw.get("type") === "assistant" && message.size > 0)
    return new Map<string, PyJson>([
      ["model", message.get("model") ?? null],
      ["service_tier", mapOf(message.get("usage")).get("speed") ?? null],
      ["worker", raw.get("sessionId") ?? null],
    ]);
  if (harness === "codex" && raw.get("type") === "turn_context") {
    const payload = mapOf(raw.get("payload"));
    return new Map(
      ["model", "effort", "service_tier"].map((key) => [key, payload.get(key) ?? null]),
    );
  }
  return raw;
}
