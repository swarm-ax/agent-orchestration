import { realpathSync } from "node:fs";

import { runStatusCommand, statusLockTimeoutMs } from "../commands/assets/status.ts";
import { ASSETS_ENV } from "../core/entry.ts";
import type { Handler } from "./slice-c-base.ts";

export { runWorktrees } from "../commands/worktrees/entry.ts";
export { ops, runProdCheck } from "./slice-ops.ts";

export const status: Handler = (argv, { cwd, env, home, assetsPath }, ctx) => {
  const timeout = statusLockTimeoutMs(env.AO_ASSETS_LOCK_WAIT_SECONDS);
  return runStatusCommand(argv, {
    ...(timeout !== undefined ? { wait: { timeout, min: 1000, max: 10000 } } : {}),
    home,
    ops: { realpathCwd: () => realpathSync.native(cwd) },
    env: ctx.assetsPath === undefined ? env : { ...env, [ASSETS_ENV]: assetsPath },
  });
};
