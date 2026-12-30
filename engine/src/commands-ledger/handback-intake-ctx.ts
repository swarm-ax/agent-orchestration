/**
 * Assets, checkout, and seal preparation for `handback-intake.ts`.
 */
import { dirname, join, resolve } from "node:path";

import { localStamp } from "../commands/ledger/clock.ts";
import { ledgerBeside, sealParts, type Target } from "../commands/ledger/common.ts";
import type { LogAssets } from "../commands/ledger/log-assets.ts";
import { logCheckoutRepo, toplevel } from "../commands/ledger/log-repo.ts";
import { preference } from "../core/entry.ts";
import { configuredLedgerAssets } from "./report-host.ts";
import { defer as deferFeature, rejectInput, type LedgerEnv } from "./report-refusal.ts";
import { climbs } from "./sandbox.ts";

export { localStamp, preference };

export function prepareIntakeContext(
  env: LedgerEnv,
  vars: Readonly<Record<string, string | undefined>>,
): { assets: LogAssets; root: string; repo: string; ledger: string } {
  if (env.assetsPath.startsWith("~") || climbs(env.assetsPath) || env.assetsPath.endsWith("/"))
    rejectInput("assets path needs Python");
  const assets = configuredLedgerAssets(env, vars);
  if (preference(assets.assets, "handback.auto_classify") === false)
    deferFeature("handback.auto_classify is disabled");
  const root = toplevel({ cwd: env.cwd, env: vars }) ?? env.cwd;
  const repo = logCheckoutRepo({ cwd: root, env: vars }, assets.repoKey);
  if (repo === undefined) rejectInput("checkout repository is unknown");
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
