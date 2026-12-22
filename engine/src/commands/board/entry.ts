import { settle, type BoardCommandResult } from "./read-entry.ts";
import type { BoardEnv } from "./sandbox.ts";
import { runTickCommand } from "./tick.ts";

export { runBoard, runSnapshot, type BoardCommandResult } from "./read-entry.ts";
export type { BoardEnv } from "./sandbox.ts";

export const runTick = (argv: readonly string[], env: BoardEnv): BoardCommandResult =>
  settle(runTickCommand, argv, env);
