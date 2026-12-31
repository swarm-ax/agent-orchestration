import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { RetroEnv } from "../../commands-retro/types.ts";
import { preference } from "../../core/assets.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { resolveAssets } from "./deferred.ts";

/** The oracle works from the real working directory, so a link into a checkout counts too. */
function requireNoCheckout(cwd: string): void {
  for (const base of new Set([cwd, realPathOf(cwd)])) {
    for (let dir = base; ; dir = dirname(dir)) {
      if (!isAbsent(join(dir, ".git"))) deferNow("inside a git checkout");
      if (dir === dirname(dir)) break;
    }
    for (const name of ["HEAD", "AGENTS.md", join(".agents", "orchestration.md")])
      if (!isAbsent(join(base, name))) deferNow("checkout policy or bare repository present");
  }
}

export function upstreamLedger(env: RetroEnv, repo: string, tracking: string | undefined): string {
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
  const assetsPath = resolveAssets(env);
  const assets = requirePlainAssets(assetsPath, repo);
  const dir = dirname(assetsPath);
  if (assets === undefined) {
    requireNoCheckout(resolve(env.cwd));
    if (!isAbsent(dir)) {
      if (!lstatSync(dir).isDirectory()) deferNow("assets directory is a link or file");
      if (readdirSync(dir).includes("plans")) deferNow("plans present");
    }
  } else {
    if (assets.has("harnesses")) deferNow("harness overlays need Python");
    // An alias of the tracking repo may bind it to this claim even if this repo is not an alias key.
    const aliases = preference(assets, "ledger.repo_aliases");
    if (
      tracking !== undefined &&
      aliases instanceof Map &&
      Array.from(aliases.keys()).some((key) => casefold(key) === tracking)
    )
      deferNow("repo aliases need Python");
    requirePlainPolicy(resolve(env.cwd), env.env);
  }
  const ledger = join(realPathOf(dir), "ledger.jsonl");
  const info = lstatSync(ledger, { throwIfNoEntry: false });
  if (info !== undefined && !info.isFile()) deferNow("not a regular file");
  return ledger;
}
