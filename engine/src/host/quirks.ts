// `_provider_quirk` (orch_assets.py) with `infer_probe` (orch_harness.py) and
// `_provider_inferred_family`, shared between board tick and dispatch-check --observed.
// Any shape this does not model returns `UNPROVEN`, and the caller defers to Python.
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { truthy } from "../reviewer-selection/catalog.ts";

const PLAIN_KEY = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9._/-]*\Z`);
const YAML_WORDS = new Set(["yes", "no", "true", "false", "on", "off", "null"]);
const supportedQuirkKey = (quirks: YamlMap, key: string | null, guardKeys: boolean): boolean =>
  !guardKeys ||
  key === null ||
  !quirks.has(key) ||
  (PLAIN_KEY.test(key) && !YAML_WORDS.has(key.toLowerCase()));
const NATIVE = new Set(["antigravity", "claude", "codex"]);

/** A value or key this cannot spell as Python would. */
export const UNPROVEN = Symbol("unproven");
type Key = string | null | typeof UNPROVEN;

function isAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1)
    if (text.charCodeAt(index) > 0x7f) return false;
  return true;
}

/** `str(value or "").lower()` for a string or a falsy value; anything else is unproven. */
function lowered(value: YamlValue | undefined, unicode: boolean): string | typeof UNPROVEN {
  if (!truthy(value)) return "";
  return typeof value === "string" && (unicode || isAscii(value)) ? value.toLowerCase() : UNPROVEN;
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
function inferredFamily(pool: YamlMap, unicode = false): Key {
  const family = pool.get("family");
  if (truthy(family))
    return typeof family === "string" && (unicode || isAscii(family))
      ? strip(family).toLowerCase()
      : UNPROVEN;
  const probe = pool.get("probe");
  const kind = lowered(probe instanceof Map ? probe.get("kind") : undefined, unicode);
  const id = lowered(pool.get("id"), unicode);
  if (kind === UNPROVEN || id === UNPROVEN) return UNPROVEN;
  if (kind === "claude" || id.includes("claude") || id.includes("anthropic")) return "anthropic";
  if (kind === "codex" || id.includes("codex") || id.includes("openai")) return "openai";
  if (kind === "antigravity" || id.includes("gemini") || id.includes("google")) return "google";
  return null;
}

/** `_provider_quirk(catalog, assets, provider, field, backend=backend, family=family)`. */
export function providerQuirk(
  catalog: YamlMap,
  config: YamlMap | undefined,
  provider: string,
  canonical: string,
  field: string,
  backend?: string,
  poolNames: "ascii" | "unicode" = "ascii",
  family?: string,
  guardKeys = false,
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
  // A scalar kind that is not a string matches no catalog key and names no driver family.
  const named = typeof driver === "string" && driver !== "" ? driver : null;
  const keys: Key[] = [
    provider,
    canonical,
    named,
    named === null ? null : inferredFamily(new Map([["id", named]])),
    inferredFamily(pool, poolNames === "unicode"),
    family !== undefined && family !== "" ? family : null,
  ];
  const quirks = catalog.get("quirks");
  if (!(quirks instanceof Map)) return undefined;
  for (const key of keys) {
    if (key === UNPROVEN) return UNPROVEN;
    if (!supportedQuirkKey(quirks, key, guardKeys)) return UNPROVEN;
    // Both YAML readers keep mapping keys as strings, including quoted and scalar-looking keys.
    const values = key === null ? undefined : quirks.get(key);
    if (values instanceof Map && values.has(field)) return values.get(field);
  }
  return undefined;
}
