/**
 * Slice C `retro-check --upstream`: the routing refusals, the approval hold and the recorded
 * upstream issue, decided from the local ledger, and the read-only report of a host with assets, plans
 * and a ledger. `defer` means: run the Python oracle (anything
 * that would call GitHub, and every state the oracle reads beyond a plain ledger).
 */
import {
  runRetroCommand,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/entry.ts";
import { printed } from "../../commands-retro/types.ts";
import { runReport } from "./report.ts";
import { runUpstream } from "./upstream.ts";

export type { RetroCommandResult, RetroEnv } from "../../commands-retro/entry.ts";

export function runRetroUpstream(
  command: string,
  argv: readonly string[],
  env: RetroEnv,
): RetroCommandResult {
  const first = runRetroCommand(command, argv, env);
  if (command !== "retro-check") return first;
  const report = printed(first.status === "defer" ? runReport(argv, env) : first, env.env);
  // Only the report's own flags reach a reason past its flags; the rest may route upstream.
  return report.status === "defer" && report.reason === "flag needs argparse"
    ? runUpstream(argv, env)
    : report;
}
