/**
 * Slice A dispatcher: one entry point over the ported selection (classify, surface, policy),
 * routing (select, defer, escalate) and dispatch (dispatch-check, launch) commands. It asks the
 * router first and never runs a TypeScript handler for a command routed to the Python bridge.
 * Every refusal to decide (unresolved environment, unknown command, a throwing handler) is a
 * `defer`, so the caller runs the Python oracle; nothing is turned into a guessed exit code.
 */
import { statSync } from "node:fs";
import { resolve } from "node:path";

import { runDispatchCheck, runLaunch, type DispatchResult } from "../commands-dispatch/entry.ts";
import type { DispatchEnv } from "../commands-dispatch/result.ts";
import {
  runDefer,
  runEscalate,
  runSelect,
  type RoutingEnv,
  type RoutingResult,
} from "../commands-routing/entry.ts";
import {
  runClassify,
  runPolicy,
  runSeverity,
  runSurface,
  type SelectionEnv,
  type SelectionResult,
} from "../commands/selection/entry.ts";
import {
  ASSETS_ENV,
  GIT_SPAWN_CODE,
  GIT_TIMEOUT_CODE,
  assetsPath,
  runGit,
  spawnTextExec,
  type Exec,
} from "../core/entry.ts";
import { routeCommand, type RouteContext } from "./router.ts";

export const SLICE_A_COMMANDS = [
  "classify",
  "surface",
  "policy",
  "severity",
  "select",
  "defer",
  "escalate",
  "dispatch-check",
  "launch",
] as const;
export type SliceACommand = (typeof SLICE_A_COMMANDS)[number];

/** Is `command` one of the Slice A commands? (Compares each name: a tuple has no native `Set` form.) */
export function isSliceA(command: string): boolean {
  for (const name of SLICE_A_COMMANDS) if (name === command) return true;
  return false;
}

export type SliceAResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

export interface SliceAContext {
  route: RouteContext;
  cwd: string;
  /** Home directory for the default assets path; defaults to `route.env.HOME`. */
  home?: string;
  /** assets.yaml; defaults to `AGENT_ORCHESTRATION_ASSETS`, else the per-user default. */
  assetsPath?: string;
  /** Git checkout root of `cwd` (dispatch commands and `select`, empty for the latter without git); resolved with git when omitted. */
  repoRoot?: string;
  /** Runs git for the checkout root; defaults to a direct spawn. */
  exec?: Exec;
}

export type SliceAEnv = RoutingEnv;
type Handler = (
  argv: readonly string[],
  env: SliceAEnv,
  vars: RouteContext["env"],
) => SelectionResult | RoutingResult | DispatchResult;

/** Harness detection needs the variables too. */
const selectionEnv = (env: SliceAEnv, vars: RouteContext["env"]): SelectionEnv => ({
  cwd: env.cwd,
  assetsPath: env.assetsPath,
  env: vars,
});

/** A record of its own: scriptc cannot narrow the routing env in place. */
const dispatchEnv = (env: SliceAEnv, vars: RouteContext["env"]): DispatchEnv => ({
  cwd: env.cwd,
  assetsPath: env.assetsPath,
  repoRoot: env.repoRoot,
  env: vars,
});

const HANDLERS: Record<SliceACommand, Handler> = {
  classify: runClassify,
  surface: runSurface,
  policy: (argv, env, vars) => runPolicy(argv, selectionEnv(env, vars)),
  severity: (argv, env, vars) => runSeverity(argv, selectionEnv(env, vars)),
  select: runSelect,
  defer: runDefer,
  escalate: runEscalate,
  "dispatch-check": (argv, env, vars) => runDispatchCheck(argv, dispatchEnv(env, vars)),
  launch: (argv, env, vars) => runLaunch(argv, dispatchEnv(env, vars)),
};

const defer = (reason: string): SliceAResult => ({ status: "defer", reason });

/** `git rev-parse --show-toplevel`, or `cwd` outside a checkout (`_default_repo_dir`); undefined if git cannot run. */
function checkoutRoot(ctx: SliceAContext): string | undefined {
  const cwd = resolve(ctx.cwd);
  const git = runGit(ctx.exec ?? spawnTextExec, ["rev-parse", "--show-toplevel"], {
    cwd,
    env: ctx.route.env,
    keepEnv: ["GIT_*"], // Python's git sees the caller's whole environment.
  });
  if (git.code === GIT_SPAWN_CODE || git.code === GIT_TIMEOUT_CODE) return undefined;
  const top = git.code === 0 ? git.stdout.trim() : "";
  return statSync(top, { throwIfNoEntry: false })?.isDirectory() === true ? top : cwd;
}

/** The paths every dispatcher hands its handlers, or why they cannot be resolved (a `defer` reason). */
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
    selectCapture: ctx.route.selectCapture,
  };
}

/** The shared result shape of the three command groups (`kind` for A1/A3, `status` for A4). */
function normalize(raw: SelectionResult | RoutingResult | DispatchResult): SliceAResult {
  if ("reason" in raw) return defer(raw.reason);
  return { status: "handled", exitCode: raw.exitCode, stdout: raw.stdout, stderr: raw.stderr };
}

/** Runs the TypeScript command when the router chose it; otherwise (or when unsure) defers. */
export function dispatchSliceA(
  command: string,
  argv: readonly string[],
  ctx: SliceAContext,
): SliceAResult {
  const route = routeCommand(command, ctx.route);
  if (route.runtime !== "native" && route.runtime !== "node") return defer(route.reason);
  if (!(SLICE_A_COMMANDS as readonly string[]).includes(command))
    return defer("not a Slice A command");
  try {
    const env = resolveEnv(ctx, command === "dispatch-check" || command === "launch");
    if (typeof env === "string") return defer(env);
    if (command === "select") env.repoRoot = ctx.repoRoot ?? checkoutRoot(ctx) ?? "";
    return normalize(HANDLERS[command as SliceACommand](argv, env, ctx.route.env));
  } catch (error) {
    return defer(`handler failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
