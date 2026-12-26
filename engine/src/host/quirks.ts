// `_provider_quirk` (orch_assets.py) with `infer_probe` (orch_harness.py) and
// `_provider_inferred_family`, shared between board tick and dispatch-check --observed.
// Any shape this does not model returns `UNPROVEN`, and the caller defers to Python.
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { truthy } from "../reviewer-selection/catalog.ts";

const NATIVE = new Set(["antigravity", "claude", "codex"]);
// A quirk key the engine models. Python's loader (`parse_assets_yaml`) reads every key as a string,
// so it answers on any other key too: deferring there is only conservative.
const PLAIN_KEY = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9._/-]*\Z`);
const WORDS = new Set(
  ["yes", "no", "true", "false", "on", "off", "null"].flatMap((word) => [
    word,
    word.charAt(0).toUpperCase() + word.slice(1),
    word.toUpperCase(),
  ]),
);

/** A value or key this cannot spell as Python would. */
export const UNPROVEN = Symbol("unproven");
type Key = string | null | typeof UNPROVEN;

function isAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1)
    if (text.charCodeAt(index) > 0x7f) return false;
  return true;
}

/** `str(value or "").lower()` for a string or a falsy value; anything else is unproven. */
function lowered(value: YamlValue | undefined): string | typeof UNPROVEN {
  if (!truthy(value)) return "";
  return typeof value === "string" && isAscii(value) ? value.toLowerCase() : UNPROVEN;
}

/** `infer_probe`: the probe Python reads for a pool, undefined where it reads none, or `UNPROVEN`. */
export function inferProbe(pool: YamlMap, id: string): YamlMap | undefined | typeof UNPROVEN {
  if (pool.get("policy") === "avoid") return undefined;
  const probe = pool.get("probe");
  if (probe instanceof Map && truthy(probe.get("kind"))) {
    const named = probe.get("kind");
    // `_provider_quirk` looks the kind up as a dict key, which a list or a mapping cannot be.
    if (Array.isArray(named) || named instanceof Map) return UNPROVEN;
    return probe;
  }
  // `group_policy` reads a policy that is not a string as avoid, and no group can lift it.
  if (
    truthy(pool.get("pay_per_use")) ||
    (pool.has("policy") && typeof pool.get("policy") !== "string")
  )
    return undefined;
  const kind = id.toLowerCase();
  return NATIVE.has(kind) ? new Map([["kind", kind]]) : undefined;
}

/** `_provider_inferred_family(pool)`. */
function inferredFamily(pool: YamlMap): Key {
  const family = pool.get("family");
  if (truthy(family))
    return typeof family === "string" && isAscii(family) ? strip(family).toLowerCase() : UNPROVEN;
  const probe = pool.get("probe");
  const kind = lowered(probe instanceof Map ? probe.get("kind") : undefined);
  const id = lowered(pool.get("id"));
  if (kind === UNPROVEN || id === UNPROVEN) return UNPROVEN;
  if (kind === "claude" || id.includes("claude") || id.includes("anthropic")) return "anthropic";
  if (kind === "codex" || id.includes("codex") || id.includes("openai")) return "openai";
  if (kind === "antigravity" || id.includes("gemini") || id.includes("google")) return "google";
  return null;
}

/** `_provider_quirk(catalog, assets, provider, field, backend=backend)`. */
export function providerQuirk(
  catalog: YamlMap,
  config: YamlMap | undefined,
  provider: string,
  canonical: string,
  field: string,
  backend?: string,
): YamlValue | undefined | typeof UNPROVEN {
  const pool = config ?? new Map([["id", provider]]);
  const id = pool.get("id");
  let driver: YamlValue | undefined;
  if (truthy(backend)) driver = backend;
  else if (typeof id === "string") {
    const probe = inferProbe(pool, id);
    if (probe === UNPROVEN) return UNPROVEN;
    if (probe !== undefined) driver = probe.get("kind");
  }
  // A kind that is not a string matches no plain key, and names no family.
  const named = typeof driver === "string" && driver !== "" ? driver : null;
  const keys: Key[] = [
    provider,
    canonical,
    named,
    named === null ? null : inferredFamily(new Map([["id", named]])),
    inferredFamily(pool),
  ];
  const quirks = catalog.get("quirks");
  if (!(quirks instanceof Map)) return undefined;
  for (const key of quirks.keys()) if (!PLAIN_KEY.test(key) || WORDS.has(key)) return UNPROVEN;
  for (const key of keys) {
    if (key === UNPROVEN) return UNPROVEN;
    // Every quirk key is a string to Python, so a `None` key, as the run's family is here, matches none.
    const values = key === null ? undefined : quirks.get(key);
    if (values instanceof Map && values.has(field)) return values.get(field);
  }
  return undefined;
}
