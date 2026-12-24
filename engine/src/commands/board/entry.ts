import { deferralReason } from "../shared/result.ts";
import { settle, type BoardCommandResult } from "./read-entry.ts";
import type { BoardEnv } from "./sandbox.ts";
import { runTickCommand } from "./tick.ts";

export { runBoard, runSnapshot, type BoardCommandResult } from "./read-entry.ts";
export type { BoardEnv } from "./sandbox.ts";

export const runTick = (argv: readonly string[], env: BoardEnv): BoardCommandResult =>
  // The host facets defer through `commands/shared`, whose reasons the tick keeps.
  settle(runTickCommand, argv, env, deferralReason);
