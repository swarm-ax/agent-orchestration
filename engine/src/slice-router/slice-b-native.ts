import { runReviewRoundCommand } from "../commands/review/review-round-cli.ts";
import { isReviewRoundText, runReviewRoundText } from "../commands/review/review-round-text.ts";
import { runScopeCommand } from "../commands/review/scope-cli.ts";
import { noteHandlerError } from "../commands/shared/handler-error.ts";
import { SelectionRefusal } from "../commands/shared/result.ts";
import { routeCommand } from "./router.ts";
import type { SliceBContext, SliceBResult } from "./slice-b.ts";

export const isSliceBNative = (command: string, _argv: readonly string[] = []): boolean =>
  command === "scope" || command === "review-round";

export function dispatchSliceBNative(
  command: string,
  argv: readonly string[],
  ctx: SliceBContext,
): SliceBResult {
  const route = routeCommand(command, ctx.route);
  if (route.runtime !== "native" && route.runtime !== "node")
    return { status: "defer", reason: route.reason };
  if (!isSliceBNative(command, argv))
    return { status: "defer", reason: "not carried by the native binary" };
  try {
    const base = { cwd: ctx.cwd, env: ctx.route.env, home: ctx.home ?? ctx.route.env.HOME };
    if (command === "review-round") {
      if (route.runtime !== "native") return { status: "defer", reason: route.reason };
      if (isReviewRoundText(argv)) return runReviewRoundText(base);
      return runReviewRoundCommand(argv, base);
    }
    return runScopeCommand(argv, { ...base, exec: ctx.exec });
  } catch (error) {
    if (error instanceof SelectionRefusal) return error.result;
    noteHandlerError(error);
    return {
      status: "defer",
      reason: `handler failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
