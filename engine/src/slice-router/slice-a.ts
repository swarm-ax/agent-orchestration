/**
 * Slice A dispatcher: one entry point over the ported selection (classify, surface, policy),
 * routing (select, defer, escalate) and dispatch (dispatch-check, launch) commands. It asks the
 * router first and never runs a TypeScript handler for a command routed to the Python bridge.
 * Every refusal to decide (unresolved environment, unknown command, a throwing handler) is a
 * `defer`, so the caller runs the Python oracle; nothing is turned into a guessed exit code.
 */
import { runDispatchCheck, runLaunch, type DispatchResult } from "../commands-dispatch/entry.ts";
import type { DispatchEnv } from "../commands-dispatch/result.ts";
import {
  holdSelectShortRef,
  runDefer,
  runEscalate,
  runSelectCommand,
  type PrefixedDiscovery,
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
import { noteHandlerError } from "../commands/shared/handler-error.ts";
import { routeCommand, type RouteContext } from "./router.ts";
import { SLICE_A_COMMANDS, type SliceACommand } from "./slice-commands.ts";
import { checkoutRoot, resolveEnv, type SliceAContext, type SliceAEnv } from "./slice-env.ts";

export { SLICE_A_COMMANDS, type SliceACommand, type SliceAContext };

/** Is `command` one of the Slice A commands? (Compares each name: a tuple has no native `Set` form.) */
export function isSliceA(command: string): boolean {
  for (const name of SLICE_A_COMMANDS) if (name === command) return true;
  return false;
}

export type SliceAResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

type Handler = (
  argv: readonly string[],
  env: SliceAEnv,
  vars: RouteContext["env"],
  globalHarness?: string,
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
  lockMeter: env.lockMeter,
});

const HANDLERS: Record<SliceACommand, Handler> = {
  classify: (argv, env, vars) => runClassify(argv, { ...env, env: vars }),
  surface: (argv, env, vars, harness) => runSurface(argv, selectionEnv(env, vars), harness),
  policy: (argv, env, vars, harness) => runPolicy(argv, selectionEnv(env, vars), harness),
  severity: (argv, env, vars) => runSeverity(argv, selectionEnv(env, vars)),
  select: runSelectCommand,
  defer: runDefer,
  escalate: runEscalate,
  "dispatch-check": (argv, env, vars) => runDispatchCheck(argv, dispatchEnv(env, vars)),
  launch: (argv, env, vars) => runLaunch(argv, dispatchEnv(env, vars)),
};

const defer = (reason: string): SliceAResult => ({ status: "defer", reason });

/** The shared result shape of the three command groups (`kind` for A1/A3, `status` for A4). */
function normalize(raw: SelectionResult | RoutingResult | DispatchResult): SliceAResult {
  if ("reason" in raw) return defer(raw.reason);
  return { status: "handled", exitCode: raw.exitCode, stdout: raw.stdout, stderr: raw.stderr };
}

/** Runs the #3391 short-ref hold for a prefixed `select` call whose other forms stay Python's. */
export function holdPrefixedSelect(
  prefix: readonly string[],
  argv: readonly string[],
  ctx: SliceAContext,
  prefixedDiscovery?: PrefixedDiscovery,
): SliceAResult | undefined {
  const route = routeCommand("select", ctx.route);
  if (route.runtime !== "native" && route.runtime !== "node") return undefined;
  try {
    const env = resolveEnv(ctx, false);
    if (typeof env === "string") return undefined;
    env.repoRoot = ctx.repoRoot ?? checkoutRoot(ctx) ?? "";
    const held = holdSelectShortRef(argv, env, prefix, prefixedDiscovery);
    return held === undefined ? undefined : normalize(held);
  } catch (error) {
    noteHandlerError(error);
    return defer(`handler failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Runs the TypeScript command when the router chose it; otherwise (or when unsure) defers. */
export function dispatchSliceA(
  command: string,
  argv: readonly string[],
  ctx: SliceAContext,
  globalHarness?: string,
): SliceAResult {
  const route = routeCommand(command, ctx.route);
  if (route.runtime !== "native" && route.runtime !== "node") return defer(route.reason);
  if (!(SLICE_A_COMMANDS as readonly string[]).includes(command))
    return defer("not a Slice A command");
  try {
    const env = resolveEnv(ctx, command === "dispatch-check" || command === "launch");
    if (typeof env === "string") return defer(env);
    if (command === "select") env.repoRoot = ctx.repoRoot ?? checkoutRoot(ctx) ?? "";
    return normalize(HANDLERS[command as SliceACommand](argv, env, ctx.route.env, globalHarness));
  } catch (error) {
    noteHandlerError(error);
    return defer(`handler failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
