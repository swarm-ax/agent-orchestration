import { helpText } from "../shared/help.ts";
import { deferralReason } from "../shared/result.ts";
import { settle, type BoardCommandResult } from "./read-entry.ts";
import type { BoardEnv } from "./sandbox.ts";
import { runTickCommand } from "./tick.ts";

export { runBoard, runSnapshot, type BoardCommandResult } from "./read-entry.ts";
export type { BoardEnv } from "./sandbox.ts";

export function runTick(argv: readonly string[], env: BoardEnv): BoardCommandResult {
  const help = helpText("tick", argv, env.env);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  // The host facets defer through `commands/shared`, whose reasons the tick keeps.
  return settle(runTickCommand, argv, env, deferralReason);
}
