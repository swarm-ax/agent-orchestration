import { modelView } from "../../commands-ledger/history-models.ts";
import { utf8Io } from "../../host/text.ts";
import type { SelectionResult } from "../selection/types.ts";
import type { BoardEnv } from "./sandbox.ts";

/** `board --models` (the lone flag only): reuses `history --models`'s strata report. */
export function boardModels(env: BoardEnv): SelectionResult {
  const vars = env.env ?? process.env;
  utf8Io(vars);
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
