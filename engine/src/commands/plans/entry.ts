import type { CommandResult } from "../shared/result.ts";
import { guarded } from "../shared/result.ts";
import { runPlansHold } from "./hold.ts";
import { runReady } from "./item-ready.ts";
import { runPlansItem as edit } from "./item.ts";
import type { PlansEnv } from "./plan-file.ts";

export { runPlansDecide } from "./decide.ts";
export { runPlansReopen } from "./reopen.ts";
export type { PlansEnv } from "./plan-file.ts";

export const runPlansPause = (argv: readonly string[], env: PlansEnv): CommandResult =>
  runPlansHold("pause", argv, env);
export const runPlansResume = (argv: readonly string[], env: PlansEnv): CommandResult =>
  runPlansHold("resume", argv, env);

/** `item ready <plan>` reads the queue (`item-ready.ts`); every other `item` form edits a plan row (`item.ts`). */
export function runPlansItem(argv: readonly string[], env: PlansEnv): CommandResult {
  const [name, plan, ...rest] = argv;
  if (name !== "ready" || plan === undefined || plan === "" || plan.startsWith("-"))
    return edit(argv, env);
  return guarded(() => runReady(plan, rest, env));
}
