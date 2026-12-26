import type { SelectionResult } from "../selection/types.ts";
import { helpText } from "../shared/help.ts";
import { deferralReason } from "../shared/result.ts";
import { settle, type BoardCommandResult } from "./read-entry.ts";
import type { BoardEnv } from "./sandbox.ts";
import { runTickCommand } from "./tick.ts";

export { runBoard, runSnapshot, type BoardCommandResult } from "./read-entry.ts";
export type { BoardEnv } from "./sandbox.ts";

const tickCommand = (argv: readonly string[], env: BoardEnv): SelectionResult => {
  const help = helpText("tick", argv, env.env);
  return help === undefined
    ? runTickCommand(argv, env)
    : { kind: "handled", exitCode: 0, stdout: help, stderr: "" };
};

export const runTick = (argv: readonly string[], env: BoardEnv): BoardCommandResult =>
  // The host facets defer through `commands/shared`, whose reasons the tick keeps.
  settle(tickCommand, argv, env, deferralReason);
