// The plain host a writing retro-check runs on, shared by dispatch, release and filing.
import { basename, dirname, join, resolve } from "node:path";

import { flagText, type Flags } from "../../commands-retro/argv.ts";
import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { checkLedgerDirCreatable } from "../ledger/host-dir.ts";
import { resolveRewrites } from "../shared/blank-path.ts";
import { deferOnUnsafeLock, retroLockPath } from "../shared/lock-db.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { retroRepo } from "./deferred.ts";

/** Check the lock path and its sidecars without taking or creating the lock. */
export function checkRetroLockCreatable(ledger: string): string {
  const realDir = checkLedgerDirCreatable(dirname(ledger));
  const path = retroLockPath(join(realDir, basename(ledger)));
  deferOnUnsafeLock(path);
  return path;
}

/** Python opens the name as given, so a `..` follows the link before it. */
function plain(path: string): string {
  if (path === "" || path.startsWith("~")) deferNow("path needs expansion");
  if (path.split("/").includes("..")) deferNow("path needs Python");
  return path;
}

/**
 * `--assets` and `--ledger` over the defaults, once the repository name, the environment, the
 * assets and the checkout policy are all ones this port models. A ledger of another name defers:
 * the archive and rotation checks go by `ledger.jsonl`.
 */
export function locate(
  flags: Flags,
  env: RetroEnv,
): { env: RetroEnv; repo: string; ledger: string } {
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
  const repo = retroRepo(flagText(flags, "--repo") ?? "");
  const assets = plain(flagText(flags, "--assets") ?? env.assetsPath);
  // Python opens the assets file under that name; it normalises only the ledger's.
  if (resolveRewrites(assets)) deferNow("path needs Python");
  const assetsPath = resolve(env.cwd, assets);
  const given = flagText(flags, "--ledger");
  // `resolve` would drop a trailing "/", which Python's open refuses.
  if (given !== undefined && resolveRewrites(given)) deferNow("path needs Python");
  const ledger =
    given === undefined
      ? join(dirname(assetsPath), "ledger.jsonl")
      : resolve(env.cwd, plain(given));
  if (basename(ledger) !== "ledger.jsonl") deferNow("ledger has another name");
  requirePlainAssets(assetsPath, repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  return { env: { ...env, assetsPath }, repo, ledger };
}
