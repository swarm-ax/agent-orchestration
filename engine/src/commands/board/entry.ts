import { guarded, type SelectionResult } from "../selection/types.ts";
import { runBoardCommand } from "./board.ts";
import type { BoardEnv } from "./sandbox.ts";
import { runSnapshotCommand } from "./snapshot.ts";
import { runTickCommand } from "./tick.ts";

export type { BoardEnv } from "./sandbox.ts";

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type BoardCommandResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

type Command = (argv: readonly string[], env: BoardEnv) => SelectionResult;

function settle(command: Command, argv: readonly string[], env: BoardEnv): BoardCommandResult {
  try {
    const raw = guarded(() => command(argv, env));
    if (raw.kind === "defer") return { status: "defer", reason: raw.reason };
    return { status: "handled", exitCode: raw.exitCode, stdout: raw.stdout, stderr: raw.stderr };
  } catch (error) {
    return {
      status: "defer",
      reason: `handler failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export const runBoard = (argv: readonly string[], env: BoardEnv): BoardCommandResult =>
  settle(runBoardCommand, argv, env);
export const runTick = (argv: readonly string[], env: BoardEnv): BoardCommandResult =>
  settle(runTickCommand, argv, env);
export const runSnapshot = (argv: readonly string[], env: BoardEnv): BoardCommandResult =>
  settle(runSnapshotCommand, argv, env);
