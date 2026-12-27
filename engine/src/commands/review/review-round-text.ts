import { hasDroppedGitStateEnv } from "../../core/entry.ts";
import { pythonOutputIsUtf8 } from "../../host/text.ts";
import { checkoutRoot } from "../selection/io.ts";
import { compatibility } from "./round-policy.ts";
import type { ScopeCommandContext, ScopeCommandResult } from "./scope-cli.ts";

export function isReviewRoundText(argv: readonly string[]): boolean {
  const ref =
    argv[0] === "--text-only"
      ? argv.slice(1)
      : argv[argv.length - 1] === "--text-only"
        ? argv.slice(0, -1)
        : [];
  const value = ref[0] ?? "";
  return (
    (ref.length === 1 && value.startsWith("--ref=")) ||
    (ref.length === 2 && value === "--ref" && ref[1]?.startsWith("-") === false)
  );
}

export function runReviewRoundText({
  cwd,
  env,
}: Pick<ScopeCommandContext, "cwd" | "env">): ScopeCommandResult {
  if (!pythonOutputIsUtf8(env) || hasDroppedGitStateEnv(env))
    return { status: "defer", reason: "review-round text inspection environment needs Python" };
  try {
    if (compatibility(checkoutRoot(cwd, env), env) === undefined) {
      return {
        status: "handled",
        exitCode: 0,
        stdout: "action: diff-check the text and record the result in the PR\n",
        stderr: "",
      };
    }
  } catch {
    return { status: "defer", reason: "review-round compatibility check needs Python" };
  }
  return { status: "defer", reason: "review-round compatibility hold needs Python" };
}
