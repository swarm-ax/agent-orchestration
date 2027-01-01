import process from "node:process";

import { deferNow, guarded, type CommandResult } from "../shared/result.ts";
import { inspectProbeArgv, liveProbeArgs } from "./probe-argv.ts";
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
    return runLiveProbeCommand(
      argv,
      options,
      liveProbeArgs(parsed.flags, options?.cwd ?? process.cwd(), options?.bridgedAvailability),
    );
  });
}
