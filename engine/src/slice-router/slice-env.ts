import { statSync } from "node:fs";
import { resolve } from "node:path";

import type { RoutingEnv } from "../commands-routing/entry.ts";
import {
  ASSETS_ENV,
  GIT_SPAWN_CODE,
  GIT_TIMEOUT_CODE,
  assetsPath,
  runGit,
  spawnTextExec,
  type Exec,
} from "../core/entry.ts";
import type { RouteContext } from "./router.ts";

export interface SliceAContext {
  route: RouteContext;
  cwd: string;
  home?: string;
  assetsPath?: string;
  repoRoot?: string;
  exec?: Exec;
}

export type SliceAEnv = RoutingEnv;

export function checkoutRoot(ctx: SliceAContext): string | undefined {
  const cwd = resolve(ctx.cwd);
  const git = runGit(ctx.exec ?? spawnTextExec, ["rev-parse", "--show-toplevel"], {
    cwd,
    env: ctx.route.env,
    keepEnv: ["GIT_*"],
  });
  if (git.code === GIT_SPAWN_CODE || git.code === GIT_TIMEOUT_CODE) return undefined;
  const top = git.code === 0 ? git.stdout.trim() : "";
  return statSync(top, { throwIfNoEntry: false })?.isDirectory() === true ? top : cwd;
}

export function resolveEnv(ctx: SliceAContext, needsRepo: boolean): SliceAEnv | string {
  const { env } = ctx.route;
  const home = ctx.home ?? env.HOME ?? "";
  let assets = ctx.assetsPath;
  if (assets === undefined) {
    if (home === "" && (env[ASSETS_ENV] ?? "") === "") return "home directory unknown";
    assets = assetsPath(env, home);
  }
  let repoRoot = ctx.repoRoot ?? ctx.cwd;
  if (ctx.repoRoot === undefined && needsRepo) {
    const top = checkoutRoot(ctx);
    if (top === undefined) return "git unavailable for the checkout root";
    repoRoot = top;
  }
  return {
    cwd: ctx.cwd,
    assetsPath: assets,
    repoRoot,
    env: ctx.route.env,
    globalHarness: ctx.route.globalHarness,
    harnessArgv: ctx.route.harnessArgv,
    selectCapture: ctx.route.selectCapture,
    lockMeter: ctx.route.lockMeter,
  };
}
