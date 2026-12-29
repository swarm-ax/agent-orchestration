import {
  isReviewRoundForgeStateRefusal,
  runReviewRoundForgeStateRefusal,
} from "../commands/review/review-round-forge-state.ts";
import { isReviewRoundText, runReviewRoundText } from "../commands/review/review-round-text.ts";
import { runScopeCommand } from "../commands/review/scope-cli.ts";
import { noteHandlerError } from "../commands/shared/handler-error.ts";
import { helpText } from "../commands/shared/help.ts";
import { NODE_SLICES, routeCommand } from "./router.ts";
import type { SliceBContext, SliceBResult } from "./slice-b.ts";

const isHelp = (argv: readonly string[]): boolean =>
  argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h");

export const isSliceBNative = (command: string, argv: readonly string[] = []): boolean =>
  command === "scope" ||
  (command === "review-round" &&
    (isReviewRoundText(argv) || isReviewRoundForgeStateRefusal(argv) || isHelp(argv)));

export function dispatchSliceBNative(
  command: string,
  argv: readonly string[],
  ctx: SliceBContext,
): SliceBResult {
  const reviewText = command === "review-round" && isReviewRoundText(argv);
  const forgeStateRefusal = command === "review-round" && isReviewRoundForgeStateRefusal(argv);
  const help = command === "review-round" && isHelp(argv);
  const route = routeCommand(
    command,
    reviewText || forgeStateRefusal || help
      ? {
          ...ctx.route,
          nodeSlices: (ctx.route.nodeSlices ?? NODE_SLICES).filter((name) => name !== command),
        }
      : ctx.route,
  );
  if (route.runtime !== "native" && route.runtime !== "node")
    return { status: "defer", reason: route.reason };
  if (help) {
    const stdout = helpText(command, argv, ctx.route.env);
    return stdout === undefined
      ? { status: "defer", reason: "flag needs argparse" }
      : { status: "handled", exitCode: 0, stdout, stderr: "" };
  }
  if (reviewText || forgeStateRefusal) {
    if (route.runtime !== "native") return { status: "defer", reason: route.reason };
    const context = { cwd: ctx.cwd, env: ctx.route.env };
    return reviewText ? runReviewRoundText(context) : runReviewRoundForgeStateRefusal(context);
  }
  if (command !== "scope") return { status: "defer", reason: "not carried by the native binary" };
  try {
    return runScopeCommand(argv, {
      cwd: ctx.cwd,
      env: ctx.route.env,
      home: ctx.home ?? ctx.route.env.HOME,
      exec: ctx.exec,
    });
  } catch (error) {
    noteHandlerError(error);
    return {
      status: "defer",
      reason: `handler failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
