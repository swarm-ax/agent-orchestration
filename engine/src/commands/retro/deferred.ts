import { resolve } from "node:path";

import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { pythonRegex } from "../../parity/regex.ts";

export const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);

export function resolveAssets(env: RetroEnv): string {
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  return resolve(env.cwd, env.assetsPath);
}
