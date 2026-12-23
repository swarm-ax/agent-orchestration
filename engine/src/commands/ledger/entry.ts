/**
 * Slice C2-mut: the ledger commands (`log`, `history`, `report`, `ledger-check`, `handback`,
 * `digest`) with the native mutations `log --event select|complete|friction|revert` (`--ref` included), on top of the read-first
 * refusals of `commands-ledger`. `defer` means: run the Python oracle (fail closed, never a guess).
 */
import { runLedgerCommand } from "../../commands-ledger/entry.ts";
import type { CommandResult } from "../shared/result.ts";
import { runLogMutation, type LedgerMutationEnv } from "./log.ts";

export type { LedgerMutationEnv } from "./log.ts";

export function runLedgerMutation(
  command: string,
  argv: readonly string[],
  env: LedgerMutationEnv,
): CommandResult {
  // Python strips URL credentials from `--ref` and says so on stderr: any URL text is its to read.
  if (command === "log" && argv.some((token) => token.includes("://")))
    return { status: "defer", reason: "URL text needs Python" };
  const first = runLedgerCommand(command, argv, {
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    env: env.env,
  });
  return command === "log" && first.status === "defer" ? runLogMutation(argv, env) : first;
}
