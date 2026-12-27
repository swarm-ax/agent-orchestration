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
import { mayColourUsage } from "../shared/help.ts";
import { runReport } from "./report.ts";
import { runUpstream } from "./upstream.ts";

export type { RetroCommandResult, RetroEnv } from "../../commands-retro/entry.ts";

export function runRetroUpstream(
  command: string,
  argv: readonly string[],
  env: RetroEnv,
): RetroCommandResult {
  if (command !== "retro-check") return runRetroCommand(command, argv, env);
  const vars = env.env ?? process.env;
  if (!pythonOutputIsUtf8(vars)) return { status: "defer", reason: "Python output is not UTF-8" };
  const first = runRetroCommand(command, argv, env);
  const report = first.status === "defer" ? runReport(argv, env) : first;
  // Only the report's own flags reach a reason past its flags; the rest may route upstream.
  const upstream = report.status === "defer" && report.reason === "flag needs argparse";
  const answer = upstream ? runUpstream(argv, env) : report;
  // Only argparse's refusals exit with 2; Python colours them for a terminal or on request.
  const refused = answer.status === "handled" && answer.exitCode === 2;
  return refused && (mayColourUsage(vars) || process.stderr.isTTY)
    ? { status: "defer", reason: "argparse may colour this refusal" }
    : answer;
}
