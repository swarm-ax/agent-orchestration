// What `history` asks of assets.yaml and the catalog before it answers for Python.
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { openCatalog } from "../../host/catalog.ts";
import type { HostInput } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { plainPool } from "../ops/check-data.ts";
import { deferNow } from "../shared/result.ts";

export { assetView } from "../../host/assets.ts";

const STANDARD_TIERS = ["default", "standard", "auto"];

/**
 * The YAML reader folds `2.0` into 2, which Python keeps a float and warns about: a provider limit
 * must be written as plain digits.
 */
const ODD_LIMIT = pythonRegex(
  String.raw`(?:max_concurrent|tpm_limit)(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?=[#,}\r\n]|$))`,
);

/** `_alias_targets` and `_repo_aliases` answer only where the host layer admits the whole file. */
export function aliased(assets: YamlMap): boolean {
  const repos = preference(assets, "ledger.repo_aliases");
  const pools = assets.get("providers");
  return (
    (repos !== undefined && repos !== null) ||
    (Array.isArray(pools) && pools.some((pool) => pool instanceof Map && pool.has("aliases")))
  );
}

/** Any provider Python could warn about, before the listing or a refusal, is Python's. */
export function requirePlainProviders(assets: YamlMap, text: string, admitted: boolean): void {
  const pools = assets.get("providers") ?? [];
  // The host layer has admitted the aliases, which `plainPool` does not list.
  const bare = (pool: YamlValue): YamlValue =>
    admitted && pool instanceof Map
      ? new Map([...pool].filter(([key]) => key !== "aliases"))
      : pool;
  if (
    !Array.isArray(pools) ||
    !pools.every((pool) => plainPool(bare(pool))) ||
    ODD_LIMIT.test(text)
  )
    deferNow("provider validation may warn");
}

/**
 * The catalog Python loads to weigh a tier. Every tier `history` admits must stay a standard one, so
 * a local quirk that says otherwise is Python's. Gives the catalog back for the tick's runs.
 */
export function requireStandardTiers(input: HostInput): YamlMap {
  const catalog = openCatalog(input);
  const quirks = catalog.get("quirks");
  for (const values of quirks instanceof Map ? quirks.values() : []) {
    const names = values instanceof Map ? values.get("standard_service_tiers") : undefined;
    if (Array.isArray(names) && !STANDARD_TIERS.every((tier) => names.includes(tier)))
      deferNow("local quirks change the standard tiers");
  }
  return catalog;
}

function sameYamlValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
    return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, idx) => sameYamlValue(item, right[idx]))
    );
  }
  if (left instanceof Map && right instanceof Map) {
    if (left.size !== right.size) return false;
    for (const key of left.keys()) {
      if (!right.has(key) || !sameYamlValue(left.get(key), right.get(key))) return false;
    }
    return true;
  }
  return false;
}

/**
 * For `history` only: defers if merged `catalog.quirks` differs in any key or field from bundled
 * `catalog.yaml` (removed/added tiers, emptied maps, changed `fast_quota_multiplier`, etc.).
 */
export function requireBundledQuirks(input: HostInput): YamlMap {
  const merged = openCatalog(input);
  const bundled = loadCatalog(skillFile("catalog.yaml"), input.assetsPath, () => undefined);
  if (!sameYamlValue(merged.get("quirks"), bundled.get("quirks")))
    deferNow("local quirks change the standard tiers");
  return merged;
}
