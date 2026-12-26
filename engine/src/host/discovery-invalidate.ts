import { unlinkSync } from "node:fs";

import { pythonRegex } from "../parity/regex.ts";
import type { DiscoveryEnv } from "./discovery-guard.ts";
import { detectDiscoveryHarness, discoveryCachePath } from "./discovery.ts";

const UNAVAILABLE_DISCOVERY = pythonRegex(
  "\\b(?:(?:unknown|unsupported|unavailable)[ _-]+(?:model|provider)(?:[ _-]+instance)?|(?:model|provider)(?:[ _-]+instance)?[ _-]+(?:(?:is[ _-]+|was[ _-]+)?(?:not[ _-]+(?:found|available|supported)|unavailable|disabled)|does not exist)|(?:model|provider)(?: instance)? ['\"`][^'\"`\\r\\n]{1,128}['\"`] (?:was |is )?(?:not found|not available|unavailable|disabled|does not exist))\\b",
  "i",
);

/** A quota or transient failure leaves the list of exposed models intact. */
export function invalidateUnavailableDiscovery(
  message: string,
  env: DiscoveryEnv,
  cwd: string,
): void {
  if (!UNAVAILABLE_DISCOVERY.test(message)) return;
  try {
    const harness = detectDiscoveryHarness(env);
    if (harness === undefined && (env.AO_DISCOVERY_FILE ?? "").trim() === "") return;
    unlinkSync(
      discoveryCachePath({
        harness: harness ?? "harness",
        env,
        cwd,
        environmentId: env.T3_ENVIRONMENT_ID,
      }),
    );
  } catch {
    // Discovery is advisory and may be absent or unwritable.
  }
}
