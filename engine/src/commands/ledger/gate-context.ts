import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { RoutingEnv } from "../../commands-routing/types.ts";
import type { YamlValue } from "../../core/yaml.ts";
import { openAssets } from "../../host/assets.ts";
import { nodeStateFiles } from "../landing/forge/state-files.ts";
import { repoKey } from "../landing/identity.ts";
import type { StorageAssets } from "../review/review-storage.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { logCheckoutRepo } from "./log-repo.ts";

type Scope = Pick<RoutingEnv, "cwd" | "assetsPath" | "env">;

export function indexedLedger(scope: Scope): string | undefined {
  const ledger = join(dirname(scope.assetsPath), "ledger.jsonl");
  const index = nodeStateFiles(scope.cwd).realpath(ledger) + ".gates.json";
  if (isAbsent(index)) return undefined;
  if (
    lstatSync(index, { throwIfNoEntry: false })?.isFile() !== true ||
    lstatSync(ledger, { throwIfNoEntry: false })?.isSymbolicLink() === true
  )
    return deferNow("gate index is not a plain file");
  return ledger;
}

type Context = { assets: StorageAssets; env: RoutingEnv; repo: string };

export function gateContext(scope: Scope, root: string, named?: string): Context {
  const view = isAbsent(scope.assetsPath) ? undefined : openAssets(scope);
  const assets = {
    map: view?.raw ?? new Map<string, YamlValue>(),
    text: view === undefined ? "" : readFileSync(scope.assetsPath, "utf8"),
  };
  const alias = (name: string) => view?.repoKey(name) ?? repoKey(name);
  const repo =
    named === undefined ? logCheckoutRepo({ cwd: root, env: scope.env }, alias) : alias(named);
  if (repo === undefined) return deferNow("repo name");
  return {
    assets,
    env: { cwd: scope.cwd, assetsPath: scope.assetsPath, repoRoot: root, env: scope.env },
    repo,
  };
}
