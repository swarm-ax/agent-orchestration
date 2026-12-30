/**
 * Slice B dispatcher: entry point for the ported review/scope command(s). It asks the router first
 * and never runs a TypeScript handler for a command routed to the Python bridge. Every refusal to
 * decide (unknown command, a throwing handler, a handler that defers) is a silent `defer`.
 */
import { runReviewRoundCommand } from "../commands/review/review-round-cli.ts";
import { isReviewRoundText, runReviewRoundText } from "../commands/review/review-round-text.ts";
import { runScopeCommand } from "../commands/review/scope-cli.ts";
import { noteHandlerError } from "../commands/shared/handler-error.ts";
import { SelectionRefusal } from "../commands/shared/result.ts";
import { routeCommand } from "./router.ts";
import type { SliceAContext } from "./slice-a.ts";
import { SLICE_B_COMMANDS, type SliceBCommand } from "./slice-commands.ts";

export { SLICE_B_COMMANDS, type SliceBCommand };

/** Is `command` one of the Slice B commands? (Compares each name: a tuple has no native `Set` form.) */
export function isSliceB(command: string): boolean {
  for (const name of SLICE_B_COMMANDS) if (name === command) return true;
  return false;
}

export type SliceBResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

export type SliceBContext = SliceAContext;

const defer = (reason: string): SliceBResult => ({ status: "defer", reason });

/** Runs the TypeScript Slice B command when the router chose it; otherwise defers silently. */
export function dispatchSliceB(
  command: string,
  argv: readonly string[],
  ctx: SliceBContext,
): SliceBResult {
  const route = routeCommand(command, ctx.route);
  if (route.runtime !== "native" && route.runtime !== "node") return defer(route.reason);
  if (!isSliceB(command)) return defer("not a Slice B command");
  try {
    const base = { cwd: ctx.cwd, env: ctx.route.env, home: ctx.home ?? ctx.route.env.HOME };
    if (command === "review-round") {
      if (isReviewRoundText(argv)) return runReviewRoundText(base);
      return runReviewRoundCommand(argv, { ...base, lockMeter: ctx.route.lockMeter });
    }
    return runScopeCommand(argv, { ...base, exec: ctx.exec });
  } catch (error) {
    if (error instanceof SelectionRefusal) return error.result;
    noteHandlerError(error);
    return defer(`handler failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
