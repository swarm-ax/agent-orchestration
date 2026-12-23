// What `history` takes from assets.yaml: the pending follow-ups and the repository aliases, and only
// from a file whose providers `_provider_choice_errors` cannot warn about.
import { dirname, join } from "node:path";

import { gitEnv, preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { openAssets } from "../../host/assets.ts";
import { openCatalog } from "../../host/catalog.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { repoKey } from "../landing/identity.ts";
import { plainPool } from "../ops/check-data.ts";
import { fromCwd } from "../ops/files.ts";
import { checkoutRoot, readPolicy } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { logAssets, type LogAssets } from "./log-assets.ts";

const STANDARD_TIERS = ["default", "standard", "auto"];

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The YAML reader folds `2.0` into 2, which Python keeps a float and warns about: a provider limit
 * must be written as plain digits.
 */
const ODD_LIMIT = pythonRegex(
  String.raw`(?:max_concurrent|tpm_limit)(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?=[#,}\r\n]|$))`,
);

export type HistoryAssets = {
  folder: string;
  followups: { ref: string; kind: string }[];
  /** `_alias_repo(_repo_key(name))`. */
  repoKey(name: string): string;
  /** For a ledger with `service_tier` rows: what Python then loads, which may warn or fail. */
  checkTiers(): void;
};

function followupsOf(assets: YamlMap): HistoryAssets["followups"] {
  const list = assets.get("followups") ?? [];
  if (!Array.isArray(list)) return deferNow("followups need Python");
  return list.flatMap((entry): HistoryAssets["followups"] => {
    if (!(entry instanceof Map)) return [];
    const ref = entry.get("ref");
    if (ref === undefined || ref === null) return [];
    if (typeof ref !== "string") return deferNow("followup ref needs Python's str()");
    const kind = entry.has("kind") ? entry.get("kind") : "review";
    if (typeof kind !== "string") return deferNow("followup kind needs Python");
    return [{ ref: cleanRef(ref) ?? "item", kind }];
  });
}

/** `_alias_targets` and `_repo_aliases` answer only where the host layer admits the whole file. */
function aliased(assets: YamlMap): boolean {
  const repos = preference(assets, "ledger.repo_aliases");
  const pools = assets.get("providers");
  return (
    (repos !== undefined && repos !== null) ||
    (Array.isArray(pools) && pools.some((pool) => pool instanceof Map && pool.has("aliases")))
  );
}

/**
 * The catalog Python loads to weigh a tier. Every tier this admits must stay a standard one, so a
 * local quirk that says otherwise is Python's.
 */
function requireStandardTiers(cwd: string, assetsPath: string, env: Env): void {
  const quirks = openCatalog({ cwd, assetsPath, env }).get("quirks");
  for (const values of quirks instanceof Map ? quirks.values() : []) {
    const names = values instanceof Map ? values.get("standard_service_tiers") : undefined;
    if (Array.isArray(names) && !STANDARD_TIERS.every((tier) => names.includes(tier)))
      deferNow("local quirks change the standard tiers");
  }
}

/**
 * assets.yaml, only in the shapes that change nothing but the pending follow-ups. `guard` sees every
 * file this opens before it is opened, and throws to leave it closed. With `aliases`, repository and
 * provider aliases are admitted through the host layer.
 */
export function historyAssets(
  cwd: string,
  given: string,
  env: Env,
  guard: (file: string) => void = () => {},
  aliases = false,
): HistoryAssets & Pick<LogAssets, "assets" | "rotateAt"> {
  if (given.endsWith("/") || given.split("/").includes("..")) deferNow("assets path needs Python");
  guard(fromCwd(cwd, given));
  const { path, present, assets, text, rotateAt } = logAssets(cwd, given, env, aliases);
  const host = { cwd, assetsPath: given, env };
  const view = aliases && aliased(assets) ? openAssets(host) : undefined;
  if (assets.has("harnesses")) deferNow("harness overlays need Python");
  // Any provider Python could warn about, before the listing or a refusal, is Python's.
  const pools = assets.get("providers") ?? [];
  // The host layer has admitted the aliases, which `plainPool` does not list.
  const bare = (pool: YamlValue): YamlValue =>
    view !== undefined && pool instanceof Map
      ? new Map([...pool].filter(([key]) => key !== "aliases"))
      : pool;
  if (
    !Array.isArray(pools) ||
    !pools.every((pool) => plainPool(bare(pool))) ||
    ODD_LIMIT.test(text)
  )
    deferNow("provider validation may warn");
  // Python holds the listing when the checkout's repository policy cannot be read. Its Git gets
  // the whole environment: a `GIT_*` variable the engine drops can move the checkout root.
  const passed = gitEnv(env);
  if (Object.keys(env).some((name) => name.startsWith("GIT_") && !(name in passed)))
    deferNow("GIT_* variables need Python");
  const root = checkoutRoot(cwd, env);
  for (const file of [".agents/orchestration.md", "AGENTS.md"]) guard(join(root, file));
  const { errors } = readPolicy(root, () => [], true);
  if (errors.some((error) => error.startsWith("cannot read ")))
    deferNow("repository policy is unreadable");
  const checkTiers = (): void => {
    if (errors.length > 0) deferNow("policy errors may warn");
    const flag = preference(assets, "usage.flag_unapproved_fast");
    if (flag !== undefined && typeof flag !== "boolean") deferNow("usage.flag_unapproved_fast");
    if (present) openAssets(host);
    requireStandardTiers(cwd, given, env);
  };
  return {
    folder: dirname(path),
    followups: followupsOf(assets),
    repoKey: view === undefined ? repoKey : (name) => view.repoKey(name),
    checkTiers,
    assets,
    rotateAt,
  };
}
