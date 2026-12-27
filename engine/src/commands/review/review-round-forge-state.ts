import { hasDroppedGitStateEnv } from "../../core/entry.ts";
import { pythonOutputIsUtf8 } from "../../host/text.ts";
import { checkoutRoot } from "../selection/io.ts";
import { compatibility } from "./round-policy.ts";
import type { ScopeCommandContext, ScopeCommandResult } from "./scope-cli.ts";

/** A ref and a forge-state path, with no flags that can precede the missing run ID refusal. */
export function isReviewRoundForgeStateRefusal(argv: readonly string[]): boolean {
  let ref = false;
  let state = false;
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at] ?? "";
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag === "--ref" && !ref) ref = true;
    else if (flag === "--forge-state" && !state) state = true;
    else return false;

    const value = equals < 0 ? argv[++at] : arg.slice(equals + 1);
    if (value === undefined || value.trim() === "" || (equals < 0 && value.startsWith("-")))
      return false;
  }
  return ref && state;
}

export function runReviewRoundForgeStateRefusal({
  cwd,
  env,
}: Pick<ScopeCommandContext, "cwd" | "env">): ScopeCommandResult {
  if (!pythonOutputIsUtf8(env) || hasDroppedGitStateEnv(env))
    return { status: "defer", reason: "review-round forge-state environment needs Python" };
  try {
    if (compatibility(checkoutRoot(cwd, env), env) === undefined) {
      return {
        status: "handled",
        exitCode: 1,
        stdout: "action: pass --run-id from the independent reviewer run\n",
        stderr: "",
      };
    }
  } catch {
    return { status: "defer", reason: "review-round compatibility check needs Python" };
  }
  return { status: "defer", reason: "review-round compatibility hold needs Python" };
}
