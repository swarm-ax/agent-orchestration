import { dirname, join } from "node:path";

import type { RoutingEnv } from "../../commands-routing/types.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { openAssets } from "../../host/assets.ts";
import { readRegularFile, lstatSync } from "../../regular-file.ts";
import { nodeStateFiles } from "../landing/forge/state-files.ts";
import { repoAliases, repoKey } from "../landing/identity.ts";
import { deferNow } from "../shared/result.ts";
import { checkPlainGateIndex } from "./gate-state.ts";
import { logCheckoutRepo } from "./log-repo.ts";

type Scope = Pick<RoutingEnv, "cwd" | "assetsPath" | "env">;

export function indexedLedger(scope: Scope): string | undefined {
  const ledger = join(dirname(scope.assetsPath), "ledger.jsonl");
  if (lstatSync(ledger, { throwIfNoEntry: false })?.isSymbolicLink() === true)
    return deferNow("ledger symlink needs gate index resolution");
  const index = nodeStateFiles(scope.cwd).realpath(ledger) + ".gates.json";
  if (lstatSync(index, { throwIfNoEntry: false }) === undefined) return undefined;
  try {
    checkPlainGateIndex(index);
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code !== "string") throw error;
    return deferNow("gate index is not a readable plain file");
  }
  return ledger;
}

export type GateAssets = { map: YamlMap; text: string };
type Context = { assets: GateAssets; env: RoutingEnv; repo: string };

type GateScope = {
  gate: string;
  root: string;
  repo?: string;
  policy?: Parameters<typeof logCheckoutRepo>[2];
  resolvedRepo?: string;
  assets?: GateAssets;
};

export function gateContext(
  scope: Scope,
  { gate, root, repo: named, policy, resolvedRepo, assets: loaded }: GateScope,
): Context {
  let assets: { map: YamlMap; text: string };
  if (loaded !== undefined) {
    assets = loaded;
  } else {
    const missing = lstatSync(scope.assetsPath, { throwIfNoEntry: false }) === undefined;
    // Surface uses Python's empty alias map for a non-mapping preference.
    const input = { ...scope, allowMalformedRepoAliases: gate === "surface" };
    assets = {
      map: missing ? new Map<string, YamlValue>() : openAssets(input).raw,
      text: missing ? "" : readRegularFile(scope.assetsPath, "utf8"),
    };
  }
  const aliases = repoAliases(assets.map);
  // The checkout helper supplies the alias key. Applying repoKey again could change the scope.
  const lookup = (name: string) => aliases.get(name) ?? name;
  const repo =
    resolvedRepo ??
    (named === undefined
      ? logCheckoutRepo({ cwd: root, env: scope.env }, aliases, policy)
      : lookup(repoKey(named)));
  if (repo === undefined) return deferNow("repo name");
  return {
    assets,
    env: { cwd: scope.cwd, assetsPath: scope.assetsPath, repoRoot: root, env: scope.env },
    repo,
  };
}
