import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import { loadCatalog, parseTime } from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { detectHarness, scopedProviders } from "./followups-actions.ts";
import { AssetsContentionError, withAssetsLock } from "./lock.ts";
import { hasInvalidGroupValues } from "./probe-write.ts";

type Env = Readonly<Record<string, string | undefined>>;

const hasLocks = (group: YamlMap): boolean => {
  const locks = group.get("exhausted_models");
  return locks instanceof Map ? locks.size > 0 : locks !== undefined && locks !== null;
};

function checkGroups(pool: YamlMap): void {
  const groups = pool.get("groups") ?? [];
  if (
    !Array.isArray(groups) ||
    groups.some((g) => !(g instanceof Map) || g.get("status") !== "ok" || hasLocks(g)) ||
    hasInvalidGroupValues([pool])
  )
    deferNow("provider quota refresh needs Python");
}

// Absence of the account directory proves the sampling result without opening a credential.
function missingAccount(pool: YamlMap, env: Env, home?: string): string | undefined {
  const id = pool.get("id");
  if (typeof id !== "string" || pool.has("probe") || pool.get("status") === "exhausted")
    deferNow("provider sampling needs Python");
  checkGroups(pool);
  const kind = id.toLowerCase();
  if (kind === "antigravity") deferNow("provider sampling needs Python");
  if (kind !== "codex" && kind !== "claude") return undefined;
  if (
    home === undefined ||
    !isAbsolute(home) ||
    env.CODEX_HOME !== undefined ||
    env.CLAUDE_CONFIG_DIR !== undefined ||
    detectHarness(env) === undefined ||
    detectHarness(env) === "codex" ||
    pool.has("pay_per_use") ||
    pool.get("policy") === "avoid"
  )
    deferNow("provider sampling needs Python");
  const dir = `${home}/.${kind}`;
  if (lstatSync(dir, { throwIfNoEntry: false })) deferNow("configured provider needs Python");
  const why =
    kind === "claude" ? `no OAuth credentials in ${dir}` : `no sessions dir at ${dir}/sessions`;
  return `${id}: unverified (${why})`;
}

export function capabilityAssets(
  text: string,
  path: string,
  env: Env,
  home?: string,
): { assets: YamlMap; notices: string[] } {
  const harness = detectHarness(env);
  const assets = admitAssetsMapping(text, (a) => scopedProviders(a, harness));
  const pending = assets.get("followups") ?? [];
  if (
    !Array.isArray(pending) ||
    pending.some(
      (f) =>
        harness === undefined ||
        !(f instanceof Map) ||
        parseTime(f.get("after"), { ms: 0, offsetMinutes: 0 }) === undefined,
    )
  )
    deferNow("probe follow-ups need Python");
  loadCatalog(skillFile("catalog.yaml"), path);
  const notices: string[] = [];
  const providers = assets.get("providers");
  if (Array.isArray(providers))
    for (const pool of providers) {
      if (!(pool instanceof Map)) deferNow("provider layout needs Python");
      const line = missingAccount(pool, env, home);
      if (line !== undefined) notices.push(line);
    }
  return { assets, notices };
}

export function lockMissingAccounts(path: string, result: CommandResult): CommandResult {
  try {
    return withAssetsLock(path, () => result);
  } catch (e) {
    if (e instanceof AssetsContentionError) return handled(1, [e.actionLine]);
    return handled(1, ["action: check assets lock access and rerun probe"]);
  }
}
