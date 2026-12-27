import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import { openAssets } from "../../host/assets.ts";
import type { HostInput } from "../../host/types.ts";
import { nodeStateFiles } from "../landing/forge/state-files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { logCheckoutRepo } from "./log-repo.ts";

export function indexedLedger(scope: HostInput): string | undefined {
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

export function gateContext(
  scope: HostInput,
  root: string,
  named: string | undefined,
): {
  assets: { map: YamlMap; text: string };
  env: HostInput & { repoRoot: string };
  repo: string;
} {
  const view = isAbsent(scope.assetsPath) ? undefined : openAssets(scope);
  const assets = {
    map: view?.raw ?? new Map(),
    text: view === undefined ? "" : readFileSync(scope.assetsPath, "utf8"),
  };
  const alias = (name: string) => view?.repoKey(name) ?? name;
  const repo =
    named === undefined ? logCheckoutRepo({ cwd: root, env: scope.env }, alias) : alias(named);
  if (repo === undefined) return deferNow("repo name");
  return { assets, env: { ...scope, repoRoot: root }, repo };
}
