// `_tier_context` and `_is_fast_tier` from orch_usage_tiers.py.
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { openCatalog } from "../../host/catalog.ts";
import { providerQuirk, UNPROVEN } from "../../host/quirks.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resolver, type Resolve } from "../../reviewer-selection/resolve.ts";
import { skillFile } from "../../skill-dir.ts";
import { configOf, nativePools } from "../board/tick-quirks.ts";
import { deferNow } from "../shared/result.ts";
import type { TierSource } from "./history-assets.ts";

const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const DEFAULT_STANDARD: readonly YamlValue[] = ["default", "standard", "auto"];

export type TierShape = {
  readonly tier: string;
  readonly source: "codex" | "claude" | "t3" | undefined;
  readonly provider: string | undefined;
  readonly driver: string | undefined;
  readonly model: string | undefined;
};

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
  const names = providerQuirk(
    catalog,
    config,
    provider,
    view?.canonicalProvider(provider) ?? provider,
    "standard_service_tiers",
    backend,
    "ascii",
    family,
    true,
  );
  if (names === UNPROVEN) return deferNow("quirk needs Python");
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
  } else if (backend === "codex" || backend === "claude")
    providers = nativePools(view, backend).map(([id]) => id);
  else return false;
  return (
    providers.length > 0 &&
    providers.every((pool) => isFastForProvider(catalog, view, pool, tier, backend, family))
  );
}

export type TierMatcher = () => (shape: TierShape) => boolean;

export function loadFastTierMatcher(source: TierSource): TierMatcher {
  let loaded: (() => ReturnType<TierMatcher>) | undefined;
  return () => {
    if (loaded !== undefined) return loaded();
    try {
      const view = source.loadView();
      const catalog = openCatalog(source.host, skillFile("catalog.yaml", source.host.env));
      let resolve: Resolve | undefined;
      const match: ReturnType<TierMatcher> = (shape) =>
        groupIsFast(shape, catalog, view, () => (resolve ??= resolver(catalog)));
      loaded = () => match;
      return match;
    } catch (error) {
      loaded = () => {
        throw error;
      };
      throw error;
    }
  };
}
