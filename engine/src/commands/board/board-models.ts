import { modelView } from "../../commands-ledger/history-models.ts";
import { pythonOutputIsUtf8 } from "../../host/text.ts";
import type { SelectionResult } from "../selection/types.ts";
import type { BoardEnv } from "./sandbox.ts";
import { checkBoardCaller } from "./state.ts";

/** `board --models` (the lone flag only): reuses `history --models`'s strata report. */
export function boardModels(env: BoardEnv): SelectionResult {
  const vars = env.env ?? process.env;
  checkBoardCaller(vars, { flags: new Map([["--models", true]]), positionals: [] });
  if (!pythonOutputIsUtf8(vars)) return { kind: "defer", reason: "Python output is not UTF-8" };
  const result = modelView(
    new Map<string, string | true>([["--models", true]]),
    { cwd: env.cwd, assetsPath: env.assetsPath, env: vars },
    true,
  );
  return result.status === "defer"
    ? { kind: "defer", reason: result.reason }
    : {
        kind: "handled",
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
}

/** Whether `argv` is the lone `--models` form handled here. */
export function isBoardModelsArgv(argv: readonly string[]): boolean {
  return argv.length === 1 && argv[0] === "--models";
}
