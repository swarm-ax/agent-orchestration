import { runStatusCommand } from "../commands/assets/status.ts";
import { ASSETS_ENV } from "../core/entry.ts";
import type { Handler } from "./slice-c-base.ts";

export { ops, runProdCheck } from "./slice-ops.ts";

export const status: Handler = (argv, { env, home, assetsPath }, ctx) =>
  runStatusCommand(argv, {
    home,
    env: ctx.assetsPath === undefined ? env : { ...env, [ASSETS_ENV]: assetsPath },
  });
