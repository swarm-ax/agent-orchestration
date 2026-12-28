/**
 * Slice C2 dispatcher: the ledger read-first commands (`log`, `history`, `report`,
 * `ledger-check`, `handback`, `digest`) as `handled` or `defer`. `defer` means: run the Python
 * oracle. A command is handled only where stdout, stderr, the exit code and the absence of writes
 * match `orch.py` byte for byte; everything else (ledger writes, any real ledger, assets or plans,
 * `--help`, abbreviations, non-ASCII or repeated flags) defers.
 */
import { runDigest } from "./digest.ts";
import { runHandback } from "./handback.ts";
import { routeHistory } from "./history-route.ts";
import { runLedgerCheck } from "./ledger-check.ts";
import { runLog } from "./log.ts";
import { runReport } from "./report.ts";
import type { LedgerCommandResult, LedgerEnv } from "./types.ts";

export const LEDGER_COMMANDS = [
  "log",
  "history",
  "report",
  "ledger-check",
  "handback",
  "digest",
] as const;
export type LedgerCommand = (typeof LEDGER_COMMANDS)[number];

const HANDLERS: Record<
  LedgerCommand,
  (argv: readonly string[], env: LedgerEnv) => LedgerCommandResult
> = {
  log: runLog,
  history: routeHistory,
  report: runReport,
  "ledger-check": runLedgerCheck,
  handback: runHandback,
  digest: runDigest,
};

export function runLedgerCommand(
  command: string,
  argv: readonly string[],
  env: LedgerEnv,
): LedgerCommandResult {
  if (!Object.hasOwn(HANDLERS, command)) return { status: "defer", reason: "not a ledger command" };
  return HANDLERS[command as LedgerCommand](argv, env);
}

export { runLedgerCheck } from "./ledger-check.ts";
export { migrateLedger } from "./ledger-migrate.ts";
export type { LedgerCommandResult, LedgerEnv };
