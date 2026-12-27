import { isReviewRoundText, runReviewRoundText } from "../commands/review/review-round-text.ts";
import { runScopeCommand } from "../commands/review/scope-cli.ts";
import { NODE_SLICES, routeCommand } from "./router.ts";
import type { SliceBContext, SliceBResult } from "./slice-b.ts";

export const isSliceBNative = (command: string, argv: readonly string[] = []): boolean =>
  command === "scope" || (command === "review-round" && isReviewRoundText(argv));

export function dispatchSliceBNative(
  command: string,
  argv: readonly string[],
  ctx: SliceBContext,
): SliceBResult {
  const reviewText = command === "review-round" && isReviewRoundText(argv);
  const route = routeCommand(
    command,
    reviewText
      ? {
          ...ctx.route,
          nodeSlices: (ctx.route.nodeSlices ?? NODE_SLICES).filter((name) => name !== command),
        }
      : ctx.route,
  );
  if (route.runtime !== "native" && route.runtime !== "node")
    return { status: "defer", reason: route.reason };
  if (reviewText)
    return route.runtime === "native"
      ? runReviewRoundText({ cwd: ctx.cwd, env: ctx.route.env })
      : { status: "defer", reason: route.reason };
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
