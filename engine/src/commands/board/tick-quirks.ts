// `_is_fast_tier` under `_provider_quirk`: whether Python weighs a tier as a standard one for a pool,
// by the `standard_service_tiers` of the merged catalog's first quirk key that sets them. A tier is
// standard here only where that is proven; a shape this does not model reads as fast, and the
// caller defers.
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { truthy } from "../../reviewer-selection/catalog.ts";
import { isAscii } from "../review/report-text.ts";
import { deferNow } from "../selection/types.ts";
import { nativePools, probeOf, requireStandardSettings } from "./tick-pools.ts";

const FIELD = "standard_service_tiers";
const TRIPLE = ["default", "standard", "auto"];
const STANDARD = new Set(TRIPLE);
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
/** A key this cannot spell as Python would. */
const UNPROVEN = Symbol("unproven");
type Key = string | null | typeof UNPROVEN;

/** `str(value or "").lower()` for a string or a falsy value; anything else is unproven. */
function lowered(value: YamlValue | undefined): string | typeof UNPROVEN {
  if (!truthy(value)) return "";
  return typeof value === "string" && isAscii(value) ? value.toLowerCase() : UNPROVEN;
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

/** `_provider_config(assets, provider)`, undefined where it is `{}`. */
function configOf(
  view: AssetsView | undefined,
  provider: string,
): YamlMap | undefined | typeof UNPROVEN {
  const id = view?.canonicalProvider(provider) ?? provider;
  const providers = view?.raw.get("providers");
  for (const pool of Array.isArray(providers) ? providers : []) {
    if (!(pool instanceof Map)) continue;
    const own = pool.get("id");
    if (typeof own !== "string") continue;
    if (!isAscii(own) || !isAscii(id)) return UNPROVEN;
    if (own.toLowerCase() === id.toLowerCase()) return pool;
  }
  return undefined;
}

/** `_provider_quirk(catalog, assets, provider, "standard_service_tiers", backend=backend)`. */
function quirk(
  catalog: YamlMap,
  view: AssetsView | undefined,
  provider: string,
  backend: string | undefined,
): YamlValue | undefined | typeof UNPROVEN {
  const config = configOf(view, provider);
  if (config === UNPROVEN) return UNPROVEN;
  const pool = config ?? new Map([["id", provider]]);
  const id = pool.get("id");
  const driver = truthy(backend)
    ? backend
    : typeof id === "string"
      ? probeOf(pool, id)?.get("kind")
      : undefined;
  // A kind that is not a string matches no plain key, and names no family.
  const named = typeof driver === "string" && driver !== "" ? driver : null;
  const keys: Key[] = [
    provider,
    view?.canonicalProvider(provider) ?? provider,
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
    if (values instanceof Map && values.has(FIELD)) return values.get(FIELD);
  }
  return undefined;
}

/** `not _is_fast_tier(...)`, where it is proven: the tier is blank or one of the pool's standard ones. */
function standard(
  catalog: YamlMap,
  view: AssetsView | undefined,
  provider: string,
  tier: string,
  backend: string | undefined,
): boolean {
  const names = quirk(catalog, view, provider, backend);
  const key = strip(tier);
  if (key === "") return true;
  if (names === UNPROVEN || !isAscii(key)) return false;
  const same = (name: YamlValue): boolean =>
    typeof name === "string" && isAscii(name) && name.toLowerCase() === key.toLowerCase();
  // Two calls, not one list: the triple stays a `string[]` on the native build.
  return Array.isArray(names) ? names.some(same) : TRIPLE.some(same);
}

/**
 * `is_fast(row, *_tier_context(...))`: false where Python weighs no pool, or a pool that keeps the
 * tier standard. A T3 row with a model takes its family from the catalog's resolver, which this does
 * not model, so it reads as fast.
 */
function fastRun(
  catalog: YamlMap,
  view: AssetsView | undefined,
  row: Readonly<Record<string, unknown>>,
  tier: string,
): boolean {
  const { source, provider } = row;
  const native = source === "codex" || source === "claude" ? source : undefined;
  let backend: string | undefined = native;
  let providers: string[];
  if (typeof provider === "string" && PROVIDER_ID.test(provider)) {
    providers = [provider];
    const config = source === "t3" ? configOf(view, provider) : null;
    if (config === UNPROVEN) return true;
    if (config === undefined) {
      if (typeof row.provider_driver === "string") backend = row.provider_driver;
      const { model, requested_model: requested } = row;
      if ((typeof model === "string" && model !== "") || typeof requested === "string") return true;
    }
  } else if (native !== undefined) providers = nativePools(view, native).map(([id]) => id);
  else return false;
  return providers.every((pool) => !standard(catalog, view, pool, tier, backend));
}

/** A usage row of a thread at work: a fast one may print an action and append friction, so it defers. */
export function requireStandardRun(
  catalog: YamlMap,
  view: AssetsView | undefined,
  row: Readonly<Record<string, unknown>>,
  tier: string,
): void {
  if (!STANDARD.has(tier) && fastRun(catalog, view, row, tier)) deferNow("tier runs need Python");
  // `_is_fast_tier` weighs the tier under the row's pool, by its canonical ID.
  const { provider } = row;
  if (typeof provider === "string" && PROVIDER_ID.test(provider)) view?.canonicalProvider(provider);
}

/** `_fast_default_actions` yields nothing: no native pool's settings file sets a fast tier. */
export function requireStandardPools(
  view: AssetsView | undefined,
  catalog: YamlMap,
  cwd: string,
  vars: NodeJS.ProcessEnv,
): void {
  // `requireStandardTiers` keeps the triple standard for every pool, so it needs no lookup.
  requireStandardSettings(
    view,
    cwd,
    vars,
    (pool, tier) => STANDARD.has(tier) || standard(catalog, view, pool, tier, "codex"),
  );
}
