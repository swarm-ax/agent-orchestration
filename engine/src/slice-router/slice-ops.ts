import { runOpsCommand, type OpsCommandResult } from "../commands/ops/entry.ts";
import { runWorktrees } from "../commands/worktrees/entry.ts";
import { ASSETS_ENV } from "../core/entry.ts";
import type { Env } from "./router.ts";

/**
 * The ops handlers read the assets location from the environment, so an explicit `assetsPath` of
 * the caller must reach them there (a `--assets` flag in `argv` still wins, as in `orch.py`).
 * Without one, `env` goes through untouched.
 */
export const ops =
  (command: string) =>
  (
    argv: readonly string[],
    scope: { cwd: string; env: Env; assetsPath: string },
    ctx: { assetsPath?: string },
  ): OpsCommandResult =>
    runOpsCommand(command, argv, {
      cwd: scope.cwd,
      env:
        ctx.assetsPath === undefined ? scope.env : { ...scope.env, [ASSETS_ENV]: scope.assetsPath },
    });

export const worktrees = (
  argv: readonly string[],
  scope: { cwd: string; env: Env; assetsPath: string },
): ReturnType<typeof runWorktrees> => runWorktrees(argv, scope);
