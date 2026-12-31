import type { Flags } from "../shared/argv.ts";
import { deferNow, guarded, type CommandResult } from "../shared/result.ts";
import { inspectProbeArgv, liveProbeArgs, probeValue } from "./probe-argv.ts";
import { runParsedProbeCapabilities, type ProbeCapabilitiesOptions } from "./probe-capabilities.ts";
import { runLiveProbeCommand, type LiveProbeOptions } from "./probe-live.ts";

function capabilityArgs(flags: Flags) {
  return {
    assets: probeValue(flags, "--assets"),
    ledger: probeValue(flags, "--ledger"),
    now: probeValue(flags, "--now"),
    full: flags.has("--full"),
    fresh: flags.has("--fresh"),
  };
}

export const runProbeCapabilities = (
  argv: readonly string[],
  options?: ProbeCapabilitiesOptions,
): CommandResult => runProbeCommand(argv, options, "capabilities");

export function runProbeCommand(
  argv: readonly string[],
  options?: LiveProbeOptions & ProbeCapabilitiesOptions,
  requiredMode?: "capabilities",
): CommandResult {
  return guarded(() => {
    const parsed = inspectProbeArgv(argv);
    if (parsed.status !== "parsed") return parsed;
    if (requiredMode !== undefined && parsed.mode !== requiredMode)
      deferNow("probe --capabilities is required");
    return parsed.mode === "capabilities"
      ? runParsedProbeCapabilities(argv, capabilityArgs(parsed.flags), options)
      : runLiveProbeCommand(argv, options, liveProbeArgs(parsed.flags));
  });
}
