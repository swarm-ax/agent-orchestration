// The plain host a writing retro-check runs on, shared by dispatch, release and filing.
import { basename, dirname, join, resolve } from "node:path";

import { flagText, type Flags } from "../../commands-retro/argv.ts";
import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { PLAIN_REPO } from "./deferred.ts";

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
  const repo = flagText(flags, "--repo") ?? "";
  if (!PLAIN_REPO.test(repo)) deferNow("repository name needs normalising");
  const assetsPath = resolve(env.cwd, plain(flagText(flags, "--assets") ?? env.assetsPath));
  const given = flagText(flags, "--ledger");
  const ledger =
    given === undefined
      ? join(dirname(assetsPath), "ledger.jsonl")
      : resolve(env.cwd, plain(given));
  if (basename(ledger) !== "ledger.jsonl") deferNow("ledger has another name");
  requirePlainAssets(assetsPath, repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  return { env: { ...env, assetsPath }, repo, ledger };
}
