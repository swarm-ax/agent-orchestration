/**
 * Slice C2-mut: the ledger commands (`log`, `history`, `report`, `ledger-check`, `handback`,
 * `digest`) with the one native mutation, `log --event select|complete`, on top of the read-first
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
  const first = runLedgerCommand(command, argv, env);
  return command === "log" && first.status === "defer" ? runLogMutation(argv, env) : first;
}
