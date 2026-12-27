/**
 * Slice B commands carried by the native binary: `scope`. `review-round` runs on Node (and falls
 * back to the Python bridge when Node is unavailable) until its review/lineage/state-store modules
 * clear scriptc's SC6001/SC6014 divergence checks (#617).
 */
import { runScopeCommand } from "../commands/review/scope-cli.ts";
import { routeCommand } from "./router.ts";
import type { SliceBContext, SliceBResult } from "./slice-b.ts";

export const isSliceBNative = (command: string): boolean => command === "scope";

export function dispatchSliceBNative(
  command: string,
  argv: readonly string[],
  ctx: SliceBContext,
): SliceBResult {
  const route = routeCommand(command, ctx.route);
  if (route.runtime !== "native" && route.runtime !== "node")
    return { status: "defer", reason: route.reason };
  if (command !== "scope") return { status: "defer", reason: "not carried by the native binary" };
  try {
    return runScopeCommand(argv, {
      cwd: ctx.cwd,
      env: ctx.route.env,
      home: ctx.home ?? ctx.route.env.HOME,
      exec: ctx.exec,
    });
  } catch (error) {
    return {
      status: "defer",
      reason: `handler failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
