/**
 * Slice C `retro-check --upstream`: the routing refusals, the approval hold and the recorded
 * upstream issue, decided from the local ledger, and the read-only report of a host with assets,
 * plans and a ledger. `defer` means: run the Python oracle (anything that would call GitHub, and
 * every state the oracle reads beyond a plain ledger). Nothing is read, not even a flag, where
 * Python may not read and write UTF-8.
 */
import {
  runRetroCommand,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/entry.ts";
import { pythonOutputIsUtf8 } from "../../host/text.ts";
import { runReport } from "./report.ts";
import { runUpstream } from "./upstream.ts";

export type { RetroCommandResult, RetroEnv } from "../../commands-retro/entry.ts";

export function runRetroUpstream(
  command: string,
  argv: readonly string[],
  env: RetroEnv,
): RetroCommandResult {
  if (command === "retro-check" && !pythonOutputIsUtf8(env.env ?? process.env))
    return { status: "defer", reason: "Python output is not UTF-8" };
  const first = runRetroCommand(command, argv, env);
  if (command !== "retro-check" || first.status !== "defer") return first;
  const report = runReport(argv, env);
  // Only the report's own flags reach a reason past its flags; the rest may route upstream.
  return report.status === "defer" && report.reason === "flag needs argparse"
    ? runUpstream(argv, env)
    : report;
}
