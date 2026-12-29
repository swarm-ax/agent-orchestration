/**
 * The board and snapshot entries, apart from `tick`: `tick` takes a lock through a descriptor in
 * `spawnSync`, which the native build cannot compile, so the native binary imports these two only.
 */
import { guarded, type SelectionResult } from "../selection/types.ts";
import { noteHandlerError } from "../shared/handler-error.ts";
import { boardModels, boardModelsNoPythonStub, isBoardModelsArgv } from "./board-models.ts";
import { runBoardCommand } from "./board.ts";
import type { BoardEnv } from "./sandbox.ts";
import { runSnapshotCommand } from "./snapshot.ts";

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type BoardCommandResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

export type Command = (argv: readonly string[], env: BoardEnv) => SelectionResult;

export function settle(
  command: Command,
  argv: readonly string[],
  env: BoardEnv,
  hosted: (error: unknown) => string | undefined = () => undefined,
): BoardCommandResult {
  try {
    const raw = guarded(() => command(argv, env));
    if (raw.kind === "defer") return { status: "defer", reason: raw.reason };
    return { status: "handled", exitCode: raw.exitCode, stdout: raw.stdout, stderr: raw.stderr };
  } catch (error) {
    const mapped = hosted(error);
    if (mapped === undefined) noteHandlerError(error);
    return {
      status: "defer",
      reason: mapped ?? `handler failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

const hasModelsFlag = (argv: readonly string[]): boolean => {
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).includes("--models");
};

export const runBoard = (argv: readonly string[], env: BoardEnv): BoardCommandResult =>
  settle(
    (args, boardEnv) =>
      isBoardModelsArgv(args)
        ? boardModels(boardEnv)
        : (boardEnv.env ?? process.env).AO_ALLOW_PYTHON === "0" && hasModelsFlag(args)
          ? boardModelsNoPythonStub("this models view needs Python")
          : runBoardCommand(args, boardEnv),
    argv,
    env,
  );
export const runSnapshot = (argv: readonly string[], env: BoardEnv): BoardCommandResult =>
  settle(runSnapshotCommand, argv, env);
