import { opaqueArgument, utf8Io } from "../../host/text.ts";
import { validateSyntax } from "../shared/argv.ts";
import { mayColourUsage, helpText } from "../shared/help.ts";
import type { CommandResult } from "../shared/result.ts";
import { guarded } from "../shared/result.ts";
import { runPlansHold } from "./hold.ts";
import { runHandoff } from "./item-handoff.ts";
import { runLifecycle } from "./item-lifecycle.ts";
import { runReady } from "./item-ready.ts";
import { runSync } from "./item-sync.ts";
import { runPlansItem as edit } from "./item.ts";
import type { PlansEnv } from "./plan-file.ts";

export { runPlansDecide } from "./decide.ts";
export { runPlansReopen } from "./reopen.ts";
export type { PlansEnv } from "./plan-file.ts";

export const runPlansPause = (argv: readonly string[], env: PlansEnv): CommandResult =>
  runPlansHold("pause", argv, env);
export const runPlansResume = (argv: readonly string[], env: PlansEnv): CommandResult =>
  runPlansHold("resume", argv, env);

/** `item ready|handoff <plan>` read a plan's queue (`item-ready.ts`, `item-handoff.ts`); every other `item` form edits a row (`item.ts`). */
export function runPlansItem(argv: readonly string[], env: PlansEnv): CommandResult {
  // argparse prints the help once it reaches the flag: plain words around it change nothing.
  const flags = argv.filter((token) => token.startsWith("-"));
  const help = helpText("item", flags, env.env);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  return guarded(() => {
    for (const arg of argv) opaqueArgument(arg, env.env);
    if (!mayColourUsage(env.env)) {
      utf8Io(env.env);
      const parsed = validateSyntax("item", argv);
      const result = runMode(parsed?.safe ?? argv, env);
      return parsed?.advisory !== undefined && result.status === "handled"
        ? { ...result, stderr: parsed.advisory + result.stderr }
        : result;
    }
    return runMode(argv, env);
  });
}

function runMode(argv: readonly string[], env: PlansEnv): CommandResult {
  const [name, plan, ...rest] = argv;
  const read =
    name === "ready"
      ? runReady
      : name === "handoff"
        ? runHandoff
        : name === "lifecycle"
          ? runLifecycle
          : name === "sync"
            ? runSync
            : undefined;
  if (read === undefined || plan === undefined || plan === "" || plan.startsWith("-"))
    return edit(argv, env);
  return guarded(() => read(plan, rest, env));
}
