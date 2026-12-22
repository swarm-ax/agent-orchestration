import type { CommandResult } from "../shared/result.ts";
import { runPlansHold } from "./hold.ts";
import type { PlansEnv } from "./plan-file.ts";

export { runPlansReopen } from "./reopen.ts";
export type { PlansEnv } from "./plan-file.ts";

export const runPlansPause = (argv: readonly string[], env: PlansEnv): CommandResult =>
  runPlansHold("pause", argv, env);
export const runPlansResume = (argv: readonly string[], env: PlansEnv): CommandResult =>
  runPlansHold("resume", argv, env);
