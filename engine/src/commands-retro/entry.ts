/**
 * Slice C4 dispatcher: `retro-check` and `backlog` as `handled` or `defer`. `defer` means: run
 * the Python oracle. A command is handled only where stdout, stderr, the exit code and the
 * absence of writes match `orch.py` byte for byte; everything else (ledger reads and writes,
 * assets, plans, checkouts, `--help`, `--full`, abbreviations, non-ASCII or repeated flags) defers.
 */
import { runBacklog } from "./backlog.ts";
import { runRetroCheck } from "./retro-check.ts";
import type { RetroCommandResult, RetroEnv } from "./types.ts";

export const RETRO_COMMANDS = ["retro-check", "backlog"] as const;
export type RetroCommand = (typeof RETRO_COMMANDS)[number];

const HANDLERS: Record<
  RetroCommand,
  (argv: readonly string[], env: RetroEnv) => RetroCommandResult
> = {
  "retro-check": runRetroCheck,
  backlog: runBacklog,
};

export function runRetroCommand(
  command: string,
  argv: readonly string[],
  env: RetroEnv,
): RetroCommandResult {
  if (!Object.hasOwn(HANDLERS, command)) return { status: "defer", reason: "not a retro command" };
  return HANDLERS[command as RetroCommand](argv, env);
}

export type { RetroCommandResult, RetroEnv };
