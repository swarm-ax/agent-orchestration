// Pure effective-catalog classifier for `history` fast service tiers (`_tier_context` and
// `_is_fast_tier` in orch_usage_tiers.py). Reuses `openCatalog`, `providerQuirk`, and `resolver`.
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { openCatalog } from "../../host/catalog.ts";
import { inferProbe, providerQuirk, UNPROVEN } from "../../host/quirks.ts";
import type { AssetsView, HostInput } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resolver, type Resolve } from "../../reviewer-selection/resolve.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow } from "../shared/result.ts";

const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const PLAIN_KEY = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9._/-]*\Z`);
const YAML_WORDS = new Set(["yes", "no", "true", "false", "on", "off", "null"]);
const DEFAULT_STANDARD: readonly YamlValue[] = ["default", "standard", "auto"];

export type TierShape = {
  readonly tier: string;
  readonly source: "codex" | "claude" | "t3" | undefined;
  readonly provider: string | undefined;
  readonly driver: string | undefined;
  readonly model: string | undefined;
};

const poolsOf = (view: AssetsView | undefined): YamlValue[] => {
  const list = view?.raw.get("providers");
  return Array.isArray(list) ? list : [];
};

function configOf(view: AssetsView | undefined, provider: string) {
  const id = view?.canonicalProvider(provider) ?? provider;
  for (const pool of poolsOf(view)) {
    const own = pool instanceof Map ? pool.get("id") : undefined;
    if (typeof own !== "string") continue;
    if (!ASCII.test(own) || !ASCII.test(id)) return UNPROVEN;
    if (own.toLowerCase() === id.toLowerCase()) return pool as YamlMap;
  }
  return undefined;
}

function nativePoolIds(view: AssetsView | undefined, source: "codex" | "claude"): string[] {
  const ids: string[] = [];
  for (const pool of poolsOf(view)) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (!(pool instanceof Map) || typeof id !== "string") continue;
    const probe = inferProbe(pool, id);
    if (probe === UNPROVEN) return deferNow("probe kind needs Python");
    if (probe !== undefined && probe.get("kind") === source) ids.push(id);
  }
  return ids.length > 0 ? ids : [source];
}

function checkQuirkKey(quirks: YamlValue | undefined, key: YamlValue | undefined): void {
  if (
    quirks instanceof Map &&
    typeof key === "string" &&
    quirks.has(key) &&
    (!PLAIN_KEY.test(key) || YAML_WORDS.has(key.toLowerCase()))
  )
    deferNow("quirk key needs Python");
}

function isFastForProvider(
  catalog: YamlMap,
  view: AssetsView | undefined,
  provider: string,
  tierLower: string,
  backend: string | undefined,
  family: string | undefined,
): boolean {
  const config = configOf(view, provider);
  if (config === UNPROVEN) return deferNow("provider config needs Python");
  const canon = view?.canonicalProvider(provider) ?? provider;
  const quirks = catalog.get("quirks");
  const configId = config === undefined ? undefined : config.get("id");
  const probe =
    config === undefined || (backend !== undefined && backend !== "")
      ? undefined
      : inferProbe(config, typeof configId === "string" ? configId : provider);
  if (probe === UNPROVEN) return deferNow("probe kind needs Python");
  const probeKind = probe === undefined ? undefined : probe.get("kind");
  const configFamily = config === undefined ? undefined : config.get("family");
  for (const key of [provider, canon, backend, probeKind, configFamily, family])
    checkQuirkKey(quirks, key);
  const names = providerQuirk(
    catalog,
    config,
    provider,
    canon,
    "standard_service_tiers",
    backend,
    family,
  );
  if (names === UNPROVEN) return deferNow("quirk needs Python");
  // Empty lists are authoritative; only fall back when missing or not a list.
  for (const name of Array.isArray(names) ? names : DEFAULT_STANDARD) {
    if (typeof name !== "string") continue;
    if (!ASCII.test(name)) return deferNow("non-ASCII standard_service_tiers");
    if (name.toLowerCase() === tierLower) return false;
  }
  return true;
}

function groupIsFast(
  { tier, source, provider, driver, model }: TierShape,
  catalog: YamlMap,
  view: AssetsView | undefined,
  getResolver: () => Resolve,
): boolean {
  let backend: string | undefined = source === "codex" || source === "claude" ? source : undefined;
  let family: string | undefined;
  let providers: string[];
  if (provider !== undefined) {
    providers = [provider];
    if (source === "t3") {
      const config = configOf(view, provider);
      if (config === UNPROVEN) return deferNow("provider config needs Python");
      if (config === undefined) {
        backend = driver ?? backend;
        const matched = model === undefined ? undefined : getResolver()(model, true, true)[0];
        const fam = matched === undefined ? undefined : matched.get("family");
        if (fam !== undefined && fam !== null && typeof fam !== "string")
          return deferNow("model family needs Python");
        family = fam ?? undefined;
      }
    }
  } else if (backend === "codex" || backend === "claude") providers = nativePoolIds(view, backend);
  else return false;
  return (
    providers.length > 0 &&
    providers.every((pool) => isFastForProvider(catalog, view, pool, tier, backend, family))
  );
}

/** Opens the effective catalog ONCE and returns a fast-tier predicate over deduplicated shapes. */
export function loadFastTierMatcher(
  host: HostInput,
  view: AssetsView | undefined,
): (shape: TierShape) => boolean {
  const catalog = openCatalog(host, skillFile("catalog.yaml", host.env));
  let modelResolve: Resolve | undefined;
  const getResolver = (): Resolve => (modelResolve ??= resolver(catalog));
  return (shape: TierShape) => groupIsFast(shape, catalog, view, getResolver);
}
