import { runHold } from "./refusals.ts";
import type { PlanCommandResult, PlansEnv } from "./types.ts";

export { runDecide, runItem, runPlan } from "./refusals.ts";
export { runPlanCheck } from "./plan-check.ts";
export type { PlanCommandResult, PlansEnv } from "./types.ts";

export const runPause = (argv: readonly string[], env: PlansEnv): PlanCommandResult =>
  runHold("pause", argv, env);
export const runResume = (argv: readonly string[], env: PlansEnv): PlanCommandResult =>
  runHold("resume", argv, env);
