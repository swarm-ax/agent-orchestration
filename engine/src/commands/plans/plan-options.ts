import { resolve } from "node:path";

import type { Flags, Rules } from "../shared/argv.ts";
import { plainName, type PlansEnv } from "./plan-file.ts";

export const flagText = (flags: Flags, name: string): string | undefined => {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
};

export const planPathRules = (rules: Rules): Rules => ({
  token: rules.token,
  value: (value, name) =>
    rules.value(value, name) && (!["--assets", "--plans-dir"].includes(name) || plainName(value)),
});

export function withAssets(env: PlansEnv, flags: Flags): PlansEnv {
  const assets = flagText(flags, "--assets");
  return assets === undefined ? env : { ...env, assetsPath: resolve(env.cwd, assets) };
}
