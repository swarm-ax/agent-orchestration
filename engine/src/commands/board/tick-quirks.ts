// `_is_fast_tier` under `_provider_quirk`: whether Python weighs a tier as a standard one for a pool,
// by the `standard_service_tiers` of the merged catalog's first quirk key that sets them. A tier is
// standard here only where that is proven; a shape this does not model reads as fast, and the
// caller defers.
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { providerQuirk, UNPROVEN } from "../../host/quirks.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { isAscii } from "../review/report-text.ts";
import { nativePools, readTierSettings, type TierChanges } from "./tick-pools.ts";

const FIELD = "standard_service_tiers";
const TRIPLE = ["default", "standard", "auto"];
const STANDARD = new Set(TRIPLE);
const PLAIN_KEY = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9._/-]*\Z`);
const WORDS = new Set(
  ["yes", "no", "true", "false", "on", "off", "null"].flatMap((word) => [
    word,
    word.charAt(0).toUpperCase() + word.slice(1),
    word.toUpperCase(),
  ]),
);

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
  const quirks = catalog.get("quirks");
  if (quirks instanceof Map)
    for (const key of quirks.keys()) if (!PLAIN_KEY.test(key) || WORDS.has(key)) return UNPROVEN;
  const canonical = view?.canonicalProvider(provider) ?? provider;
  return providerQuirk(catalog, config, provider, canonical, FIELD, backend);
}

/** `not _is_fast_tier(...)`, where it is proven: the tier is blank or one of the pool's standard ones. */
function standard(
  catalog: YamlMap,
  view: AssetsView | undefined,
  provider: string,
  tier: string,
  backend: string | undefined,
): boolean | undefined {
  const names = quirk(catalog, view, provider, backend);
  const key = strip(tier);
  if (key === "") return true;
  if (names === UNPROVEN || !isAscii(key)) return undefined;
  const same = (name: YamlValue): boolean =>
    typeof name === "string" && isAscii(name) && name.toLowerCase() === key.toLowerCase();
  if (Array.isArray(names) && names.some((name) => typeof name === "string" && !isAscii(name)))
    return undefined;
  // Two calls, not one list: the triple stays a `string[]` on the native build.
  return Array.isArray(names) ? names.some(same) : TRIPLE.some(same);
}

export function fastPools(
  catalog: YamlMap,
  view: AssetsView | undefined,
  row: Readonly<Record<string, unknown>>,
  tier: string,
): { providers: string[]; fast: boolean | undefined } {
  const { source, provider } = row;
  const native = source === "codex" || source === "claude" ? source : undefined;
  let backend: string | undefined = native;
  let providers: string[] = [];
  if (typeof provider === "string" && PROVIDER_ID.test(provider)) {
    providers = [provider];
    const config = source === "t3" ? configOf(view, provider) : null;
    if (config === UNPROVEN) return { providers, fast: undefined };
    if (config === undefined) {
      if (typeof row.provider_driver === "string") backend = row.provider_driver;
      const { model, requested_model: requested } = row;
      if ((typeof model === "string" && model !== "") || typeof requested === "string")
        return { providers, fast: undefined };
    }
  } else if (native !== undefined) providers = nativePools(view, native).map(([id]) => id);
  const kept = providers.map((pool) => standard(catalog, view, pool, tier, backend));
  if (providers.length === 0 || kept.includes(true)) return { providers, fast: false };
  return { providers, fast: kept.includes(undefined) ? undefined : true };
}

export function mayBeFast(
  catalog: YamlMap,
  view: AssetsView | undefined,
  row: Readonly<Record<string, unknown>>,
  tier: string,
): boolean {
  if (!STANDARD.has(tier) && fastPools(catalog, view, row, tier).fast !== false) return true;
  // `_is_fast_tier` weighs the tier under the row's pool, by its canonical ID.
  const { provider } = row;
  if (typeof provider === "string" && PROVIDER_ID.test(provider)) view?.canonicalProvider(provider);
  return false;
}

/** `_fast_default_actions` from native provider settings. */
export function readPoolChanges(
  view: AssetsView | undefined,
  catalog: YamlMap,
  cwd: string,
  vars: NodeJS.ProcessEnv,
  now: string,
): TierChanges {
  // `requireStandardTiers` keeps the triple standard for every pool, so it needs no lookup.
  return readTierSettings(
    view,
    cwd,
    vars,
    (pool, tier, source) => STANDARD.has(tier) || standard(catalog, view, pool, tier, source),
    now,
  );
}
