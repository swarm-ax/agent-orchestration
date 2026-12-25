import { openPolicy } from "../../host/policy.ts";
import type { AssetsView } from "../../host/types.ts";
import { checkoutRoot } from "../selection/io.ts";
import type { BoardEnv } from "./sandbox.ts";
import { readWorktreeAdvisory } from "./worktree-summary.ts";

export function worktreeSummary(env: BoardEnv, assets: AssetsView): string | undefined {
  return readWorktreeAdvisory({
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    env: env.env ?? process.env,
    assets: assets.raw,
    policy: () => openPolicy(checkoutRoot(env.cwd, env.env)),
  });
}
