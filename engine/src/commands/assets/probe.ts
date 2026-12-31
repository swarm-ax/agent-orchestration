import { deferNow, guarded, type CommandResult } from "../shared/result.ts";
import { inspectProbeArgv, liveProbeArgs } from "./probe-argv.ts";
import { liveCaller } from "./probe-caller.ts";
import type { ProbeCapabilitiesOptions } from "./probe-capabilities.ts";
import { runLiveProbeCommand, type LiveProbeOptions } from "./probe-live.ts";

export const runProbeCapabilities = (
  argv: readonly string[],
  options?: ProbeCapabilitiesOptions,
): CommandResult => runProbeCommand(argv, options, "capabilities");

export function runProbeCommand(
  argv: readonly string[],
  options?: LiveProbeOptions,
  requiredMode?: "capabilities",
): CommandResult {
  return guarded(() => {
    const parsed = inspectProbeArgv(argv);
    if (parsed.status !== "parsed") return parsed;
    if (requiredMode !== undefined && parsed.mode !== requiredMode)
      deferNow("probe --capabilities is required");
    const caller = liveCaller(options);
    return runLiveProbeCommand(argv, options, {
      caller,
      args: liveProbeArgs(parsed.flags, caller.cwd, options?.bridgedAvailability),
    });
  });
}
