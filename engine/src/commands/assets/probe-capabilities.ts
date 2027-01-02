import { dirname, join, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { probeCapabilityLines } from "../../outcomes/capabilities.ts";
import { deferNow } from "../shared/result.ts";
import { requireReadOnlyCapabilityAssets } from "./probe-capability-file.ts";
import type { probeClock } from "./probe-clock.ts";
import {
  checkProbeLayout,
  isRecoverableReadFailure,
  LEDGER_ADVISORY,
  readEvidence,
} from "./probe-evidence.ts";
export { checkProbeLayout };

export type ProbeCapabilitiesOptions = {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
};

class EvidenceUnavailable extends Error {}

export function planProbeEvidence(
  ledger: string,
  {
    clock,
    env,
    p,
    raw,
    snapshot,
  }: {
    clock: ReturnType<typeof probeClock>;
    env: NonNullable<ProbeCapabilitiesOptions["env"]>;
    p: { full: boolean; fresh: boolean };
    raw: string;
    snapshot: string | undefined;
  },
  pendingWork: () => boolean,
): (committed?: boolean) => string[] {
  const lines = (committed: boolean): string[] => {
    try {
      const stamps = new Map<string, bigint>();
      const { rows, cachePresent } = readEvidence(ledger, {
        useCache: env.AO_LEDGER_CACHE !== "0",
        fresh: p.fresh,
        fail: (kind, reason, cacheDependent, cause) => {
          if (isRecoverableReadFailure(kind, cause, pendingWork(), committed) && !cacheDependent)
            throw new EvidenceUnavailable();
          deferNow(reason);
        },
        stamps,
        wallClockMs: clock.wall ? Math.floor(clock.now.ms) : undefined,
      });
      if (cachePresent) requireReadOnlyCapabilityAssets(raw, snapshot, pendingWork());
      return probeCapabilityLines(rows, { asOf: clock.micros, stamps, full: p.full });
    } catch (error) {
      if (error instanceof EvidenceUnavailable) return [LEDGER_ADVISORY];
      throw error;
    }
  };
  const initial = lines(false);
  return (committed) => (committed === true ? lines(true) : initial);
}

export function checkFreshCapabilityCache(
  p: { capabilities: boolean; fresh: boolean },
  env: NonNullable<ProbeCapabilitiesOptions["env"]>,
  historyKind: string,
): void {
  if (p.capabilities && p.fresh && env.AO_LEDGER_CACHE !== "0" && historyKind === "append")
    deferNow("capability cache refresh needs Python");
}

export function checkCapabilityConfiguration(
  capabilities: boolean,
  assets: YamlMap,
  caller: {
    raw: string;
    ledger: string | undefined;
  },
): void {
  if (!capabilities) return;
  const layout = preference(assets, "ledger.layout");
  checkProbeLayout(
    caller.ledger ?? join(dirname(resolve(caller.raw)), "ledger.jsonl"),
    layout,
    "refuse",
  );
}
