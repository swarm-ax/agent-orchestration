/**
 * Slice C `retro-check --upstream`: the routing refusals, the approval hold and the recorded
 * upstream issue, decided from the local ledger. `defer` means: run the Python oracle (anything
 * that would call GitHub, and layouts beyond the numbered archives and active ledger).
 */
import {
  runRetroCommand,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/entry.ts";
import { guarded } from "../../commands-retro/types.ts";
import { runLandingLane } from "./deferred-landing.ts";
import { runReleaseDispatch } from "./dispatch-release.ts";
import { runDispatch } from "./dispatch.ts";
import { runFiling } from "./filing.ts";
import { runPlainReport } from "./report.ts";
import { runUpstream } from "./upstream.ts";

export type { RetroCommandResult, RetroEnv } from "../../commands-retro/entry.ts";

export function runRetroUpstream(
  command: string,
  argv: readonly string[],
  env: RetroEnv,
): RetroCommandResult {
  const first = runRetroCommand(command, argv, env);
  if (command !== "retro-check" || first.status !== "defer") return first;
  return argv.includes("--landing-lane")
    ? guarded(() => runLandingLane(argv, env))
    : argv.some((arg) => arg === "--upstream" || arg.startsWith("--upstream="))
      ? runUpstream(argv, env)
      : argv.includes("--file")
        ? runFiling(argv, env)
        : argv.includes("--dispatch")
          ? argv.includes("--release")
            ? guarded(() => runReleaseDispatch(argv, env))
            : runDispatch(argv, env)
          : runPlainReport(argv, env);
}
