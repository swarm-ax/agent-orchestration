import { resolve } from "node:path";

import { PLAIN_REPO } from "../../commands-retro/retro-check.ts";
import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { repoKey } from "../landing/identity.ts";
import { resolveRewrites } from "../shared/blank-path.ts";

export function retroRepo(raw: string): string {
  const key = repoKey(raw);
  return PLAIN_REPO.test(key) ? key : deferNow("repository key needs Python");
}

export function resolveAssets(env: RetroEnv): string {
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  if (resolveRewrites(env.assetsPath)) deferNow("assets path needs Python");
  return resolve(env.cwd, env.assetsPath);
}
