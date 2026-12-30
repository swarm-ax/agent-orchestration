import type { CommandResult } from "../shared/result.ts";
import { runProbeCapabilities, type ProbeCapabilitiesOptions } from "./probe-capabilities.ts";
import { runLiveProbeCommand, type LiveProbeOptions } from "./probe-live.ts";

export function runProbeCommand(
  argv: readonly string[],
  options?: LiveProbeOptions & ProbeCapabilitiesOptions,
): CommandResult {
  return argv.some((arg) => arg === "--capabilities" || arg.startsWith("--capabilities="))
    ? runProbeCapabilities(argv, options)
    : runLiveProbeCommand(argv, options);
}
