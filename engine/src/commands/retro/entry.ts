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

export type { RetroCommandResult, RetroEnv } from "../../commands-retro/entry.ts";

export function runRetroUpstream(
  command: string,
  argv: readonly string[],
  env: RetroEnv,
): RetroCommandResult {
  const first = runRetroCommand(command, argv, env);
  if (command !== "retro-check" || first.status !== "defer") return first;
  const hasOption = (name: string): boolean =>
    argv.some((token) => token === name || token.startsWith(name + "="));
  return hasOption("--landing-lane")
    ? guarded(() => runLandingLane(argv, env))
    : hasOption("--upstream")
      ? guarded(() => runDeferredUpstream(argv, env))
      : hasOption("--dispatch")
        ? argv.includes("--release")
          ? guarded(() => runReleaseDispatch(argv, env))
          : runDispatch(argv, env)
        : runDeferredRetroCheck(argv, env);
}
