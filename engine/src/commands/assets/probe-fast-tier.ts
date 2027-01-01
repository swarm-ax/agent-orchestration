// The fast tiers account settings set by default (`_fast_provider_defaults` in orch_usage_tiers.py).
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { providerQuirk, UNPROVEN } from "../../host/quirks.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { pools, providerConfig } from "../../reviewer-selection/entry.ts";
import { opened, settingsFiles, type Source } from "../board/tick-pools.ts";
import { pyJoin } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import { resolvePoolId } from "./admit.ts";
import { claudeFastMode } from "./probe-accounts.ts";
import type { ProbeCaller } from "./probe-paths.ts";
import { isPyPrintable, pyAsciiInner, pyShown } from "./probe-text.ts";
import { inspectCodexToml } from "./probe-toml.ts";

export { resolvePoolId };

const STANDARD: readonly YamlValue[] = ["default", "standard", "auto"];
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type FastTierDefault = {
  readonly provider: string;
  readonly path: string;
  readonly field: string;
  readonly standard: string;
  readonly tier: string;
};
type Setting = { readonly field: string; readonly standard: string; readonly tier: string };

/** The tier one settings file sets, undefined where Python reads none. */
function configured(path: string, backend: Source): Setting | undefined {
  const bytes = opened(path, true);
  if (bytes === undefined) return undefined;
  if (backend === "claude") {
    const fast = claudeFastMode(bytes) ?? deferNow("fast-tier");
    return fast ? { field: "fastMode", standard: "false", tier: "fast" } : undefined;
  }
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return undefined; // `tomllib` raises a ValueError, and Python skips the file.
  }
  const read = inspectCodexToml(text);
  if (read.kind === "defer") deferNow("fast-tier");
  if (read.kind === "none") return undefined;
  const { profile, tier } = read;
  if (profile === undefined) return { field: "service_tier", standard: "default", tier };
  const label = pyShown(isPyPrintable(profile) ? profile : pyAsciiInner(profile), 50);
  return { field: `profiles.${label}.service_tier`, standard: "default", tier };
}

/** `_is_fast_tier(catalog, assets, provider, tier, backend=backend)`. */
function isFastTier(
  catalog: YamlMap,
  assets: YamlMap,
  provider: string,
  backend: Source,
  tier: string,
): boolean {
  const key = casefold(strip(tier));
  if (key === "") return false;
  const id = resolvePoolId(assets, provider);
  const config = providerConfig(pools(assets), id);
  const names = providerQuirk(catalog, config, provider, id, "standard_service_tiers", backend);
  if (names === UNPROVEN) deferNow("fast-tier");
  const standard = Array.isArray(names) ? names : STANDARD;
  return !standard.some((name) => typeof name === "string" && casefold(name) === key);
}

/** `_fast_provider_defaults(catalog, assets)`. */
export function fastTierDefaults(
  assets: YamlMap,
  { catalog, caller }: { readonly catalog: YamlMap; readonly caller: ProbeCaller },
  admitPaths: boolean,
): FastTierDefault[] {
  const view = { raw: assets, canonicalProvider: (id: string) => resolvePoolId(assets, id) };
  const found: FastTierDefault[] = [];
  const pathOf = (home: string, file: string) =>
    pyJoin(caller.userPath(home, admitPaths).lexical, file);
  for (const backend of ["codex", "claude"] as const)
    for (const [provider, path] of settingsFiles(view, backend, caller.cwd, caller.env, pathOf)) {
      const set = configured(path, backend);
      if (set !== undefined && isFastTier(catalog, assets, provider, backend, set.tier))
        found.push({ provider, path, ...set });
    }
  return found;
}
