/**
 * Slice C `retro-check --upstream`: the routing refusals, the approval hold and the recorded
 * upstream issue, decided from the local ledger. `defer` means: run the Python oracle (anything
 * that would call GitHub, and every state the oracle reads beyond a plain ledger).
 */
import {
  runRetroCommand,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/entry.ts";
import { guarded } from "../../commands-retro/types.ts";
import { runLandingLane } from "./deferred-landing.ts";
import { runDeferredUpstream } from "./deferred-upstream.ts";
import { runDeferredRetroCheck } from "./deferred.ts";
import { runReleaseDispatch } from "./dispatch-release.ts";
import { runDispatch } from "./dispatch.ts";
import { runFiling } from "./filing.ts";
import { runUpstream } from "./upstream.ts";

export type { RetroCommandResult, RetroEnv } from "../../commands-retro/entry.ts";

export function runRetroUpstream(
  command: string,
  argv: readonly string[],
  env: RetroEnv,
): RetroCommandResult {
  const first = runRetroCommand(command, argv, env);
  if (command !== "retro-check" || first.status !== "defer") return first;
  const second = runUpstream(argv, env);
  if (second.status !== "defer") return second;
  const third = argv.includes("--landing-lane")
    ? guarded(() => runLandingLane(argv, env))
    : argv.includes("--upstream")
      ? guarded(() => runDeferredUpstream(argv, env))
      : argv.includes("--file")
        ? runFiling(argv, env)
        : argv.includes("--dispatch")
          ? argv.includes("--release")
            ? guarded(() => runReleaseDispatch(argv, env))
            : runDispatch(argv, env)
          : runDeferredRetroCheck(argv, env);
  return third.status === "defer" ? second : third;
}
