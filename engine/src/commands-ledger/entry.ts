/**
 * Slice C2 dispatcher: the ledger read-first commands (`log`, `history`, `report`,
 * `ledger-check`, `handback`, `digest`) as `handled` or `defer`. `defer` means: run the Python
 * oracle. A command is handled only where stdout, stderr, the exit code and the absence of writes
 * match `orch.py` byte for byte; everything else (ledger writes, any real ledger, assets or plans,
 * `--help`, abbreviations, non-ASCII or repeated flags) defers.
 */
import { runDigest } from "./digest.ts";
import { runHandback } from "./handback.ts";
import { historyBy } from "./history-by.ts";
import { calibrationView } from "./history-calibration.ts";
import { compareView } from "./history-compare.ts";
import { pacingHistory } from "./history-pacing.ts";
import { runHistory } from "./history.ts";
import { runLedgerCheck } from "./ledger-check.ts";
import { runLog } from "./log.ts";
import { runReport } from "./report.ts";
import { guarded, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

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
  history: runHistory,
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
  if (command === "history" && argv.some((arg) => arg.split("=", 1)[0] === "--compare"))
    return guarded(() => compareView(argv, env));
  if (command === "history" && argv.some((arg) => arg.split("=", 1)[0] === "--calibration"))
    return guarded(() => calibrationView(argv, env), "calibration input needs Python");
  if (command === "history" && argv.some((arg) => arg.split("=", 1)[0] === "--pacing"))
    return guarded(() => pacingHistory(argv, env));
  if (
    command === "history" &&
    !argv.includes("--usage") &&
    argv.some((arg) => arg.split("=", 1)[0] === "--by")
  )
    return guarded(() => historyBy(argv, env), "grouping needs Python");
  if (!Object.hasOwn(HANDLERS, command)) return { status: "defer", reason: "not a ledger command" };
  return HANDLERS[command as LedgerCommand](argv, env);
}

export type { LedgerCommandResult, LedgerEnv };
