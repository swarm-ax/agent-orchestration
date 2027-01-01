// What `history` asks of assets.yaml and the catalog before it answers for Python.
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { openCatalog } from "../../host/catalog.ts";
import type { HostInput } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { plainPool } from "../ops/check-data.ts";
import { deferNow } from "../shared/result.ts";

export { assetView } from "../../host/assets.ts";

const BUNDLED_STANDARD_TIERS: Readonly<Record<string, readonly string[]>> = {
  claude: ["default", "standard", "auto"],
  anthropic: ["default", "standard", "auto"],
  codex: ["default", "standard", "flex", "auto"],
  openai: ["default", "standard", "flex", "auto"],
};

function sameTiers(actual: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return expected.every((name, idx) => actual[idx] === name);
}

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
 * The catalog Python loads to weigh a tier. Any quirk that deviates from the bundled defaults
 * (added or removed tier, emptied map, or extra quirk key) defers to Python.
 */
export function requireStandardTiers(input: HostInput): YamlMap {
  const catalog = openCatalog(input);
  const quirks = catalog.get("quirks");
  if (!(quirks instanceof Map)) deferNow("local quirks change the standard tiers");
  for (const key of quirks.keys()) {
    if (typeof key !== "string" || !Object.hasOwn(BUNDLED_STANDARD_TIERS, key))
      deferNow("local quirks change the standard tiers");
  }
  for (const key of Object.keys(BUNDLED_STANDARD_TIERS)) {
    const expected = BUNDLED_STANDARD_TIERS[key];
    const values = quirks.get(key);
    const names = values instanceof Map ? values.get("standard_service_tiers") : undefined;
    if (expected === undefined || !sameTiers(names, expected))
      deferNow("local quirks change the standard tiers");
  }
  return catalog;
}
