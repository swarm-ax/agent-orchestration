/**
 * Assets, checkout, and seal preparation for `handback-intake.ts`.
 */
import { dirname, join, resolve } from "node:path";

import { pyTruthy } from "../commands/landing/forge/py-value.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { ledgerBeside, sealParts, type Target } from "../commands/ledger/common.ts";
import { logAssets, type LogAssets } from "../commands/ledger/log-assets.ts";
import { explicitRepo, logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import { preference, preferenceInt, pyRepr, type YamlMap } from "../core/entry.ts";
import { handbackCheckout } from "./handback-checkout.ts";
import { climbs } from "./sandbox.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

export { requirePlainRef } from "./handback-checkout.ts";
export { localStamp, preference, preferenceInt, pyRepr };

export function autoClassify(assets: YamlMap): boolean {
  const value = preference(assets, "handback.auto_classify");
  return typeof value !== "boolean" || pyTruthy(value);
}

export function prepareIntakeContext(
  env: LedgerEnv,
  vars: Readonly<Record<string, string | undefined>>,
  explicit: string,
  repoDir: string,
): { assets: LogAssets; root: string; repo: string; ledger: string } {
  if (env.assetsPath.startsWith("~") || climbs(env.assetsPath) || env.assetsPath.endsWith("/"))
    deferNow("assets path needs Python");
  const assets = logAssets(env.cwd, env.assetsPath, vars, true, true);
  const { cwd: root } = handbackCheckout(env, repoDir);
  const repo =
    explicit === ""
      ? logCheckoutRepo({ cwd: root, env: vars }, assets.aliases)
      : explicitRepo(explicit, assets.aliases);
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
