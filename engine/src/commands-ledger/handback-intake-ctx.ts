/**
 * Assets, checkout, and seal preparation for `handback-intake.ts`.
 */
import { dirname, join, resolve } from "node:path";

import { localStamp } from "../commands/ledger/clock.ts";
import { ledgerBeside, sealParts, type Target } from "../commands/ledger/common.ts";
import { logAssets, type LogAssets } from "../commands/ledger/log-assets.ts";
import { explicitRepo, logCheckoutRepo, toplevel } from "../commands/ledger/log-repo.ts";
import { preference, pyRepr, type YamlMap } from "../core/entry.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { climbs } from "./sandbox.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

export { localStamp, preference, pyRepr };
export type { YamlMap };

/**
 * Python records and looks up the cleaned or forge-verified ref; only a ref that is both as typed
 * is modelled here.
 */
export function requirePlainRef(ref: string): void {
  if (ref.includes("#") || ref.includes("://") || cleanRef(ref) !== ref)
    deferNow("receipt intake ref needs Python");
}

function guardHandbackOverlay(assets: YamlMap): void {
  const harnesses = assets.get("harnesses");
  if (!(harnesses instanceof Map)) return;
  for (const scope of harnesses.values()) {
    const prefs = scope instanceof Map ? scope.get("preferences") : undefined;
    if (prefs instanceof Map && prefs.has("handback"))
      deferNow("handback harness preferences need Python");
  }
}

export function prepareIntakeContext(
  env: LedgerEnv,
  vars: Readonly<Record<string, string | undefined>>,
  explicit: string,
): { assets: LogAssets; root: string; repo: string; ledger: string } {
  if (env.assetsPath.startsWith("~") || climbs(env.assetsPath) || env.assetsPath.endsWith("/"))
    deferNow("assets path needs Python");
  const assets = logAssets(env.cwd, env.assetsPath, vars, true);
  guardHandbackOverlay(assets.assets);
  if (preference(assets.assets, "handback.auto_classify") === false)
    deferNow("handback.auto_classify is disabled");
  const root = toplevel({ cwd: env.cwd, env: vars }) ?? env.cwd;
  const repo =
    explicit === ""
      ? logCheckoutRepo({ cwd: root, env: vars }, assets.repoKey)
      : explicitRepo(explicit, assets.repoKey, false);
  if (repo === undefined) deferNow("checkout repository is unknown");
  const ledger = join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl");
  return { assets, root, repo, ledger };
}

export function prepareSeal(
  env: LedgerEnv,
  vars: Readonly<Record<string, string | undefined>>,
  skillVersion: string,
  assets: LogAssets,
): { target: Target; seal: { key: string; version: string } } {
  return {
    target: ledgerBeside(assets, false),
    seal: sealParts({ ...env, env: vars, skillVersion }),
  };
}
