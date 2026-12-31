import { preference } from "../../core/assets.ts";
import { probeCapabilityLines } from "../../outcomes/capabilities.ts";
import { pyJoin } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import { checkUnscopedCapabilityProviders, hasFastTierDefault } from "./probe-accounts.ts";
import { requireReadOnlyCapabilityAssets } from "./probe-capability-file.ts";
import type { probeClock } from "./probe-clock.ts";
import { checkProbeLayout, LEDGER_ADVISORY, readEvidence } from "./probe-evidence.ts";
import { probeAccountSetting, type ProbeCaller, type ProbeIdentitySource } from "./probe-paths.ts";
export { checkProbeLayout };
export { readCapabilityAssets } from "./probe-capability-file.ts";

export type ProbeCapabilitiesOptions = {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly identity?: ProbeIdentitySource;
};

function checkFastTierConfig(caller: ProbeCaller, assets: string): void {
  for (const [backend, file] of [
    ["codex", "config.toml"],
    ["claude", "settings.json"],
  ] as const) {
    const dir = caller.userPath(probeAccountSetting(backend, undefined, caller.env)).lexical;
    if (hasFastTierDefault(pyJoin(dir, file), backend, assets))
      deferNow("fast-tier config needs Python");
  }
}

class EvidenceUnavailable extends Error {}

export function planProbeEvidence(
  ledger: string,
  {
    clock,
    env,
    p,
    raw,
    real,
    snapshot,
  }: {
    clock: ReturnType<typeof probeClock>;
    env: NonNullable<ProbeCapabilitiesOptions["env"]>;
    p: { full: boolean; fresh: boolean };
    raw: string;
    real: string | undefined;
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
        fail: (kind, reason, cacheDependent) => {
          if (
            (kind === "encoding" || kind === "access" || kind === "unreachable") &&
            !cacheDependent &&
            !pendingWork()
          )
            throw new EvidenceUnavailable();
          deferNow(reason);
        },
        stamps,
        wallClockMs: clock.wall ? Math.floor(clock.now.ms) : undefined,
      });
      if (cachePresent || p.fresh)
        requireReadOnlyCapabilityAssets(raw, real, snapshot, pendingWork());
      return probeCapabilityLines(rows, { asOf: clock.micros, stamps, full: p.full });
    } catch (error) {
      if (committed || error instanceof EvidenceUnavailable) return [LEDGER_ADVISORY];
      throw error;
    }
  };
  const initial = lines(false);
  return (committed) => (committed === true ? lines(true) : initial);
}

export function checkCapabilityConfiguration(
  availableKind: string | undefined,
  assets: Parameters<typeof checkUnscopedCapabilityProviders>[0],
  caller: ProbeCaller,
  lexicalAssets: string,
  ledger: string,
): void {
  if (availableKind === undefined) return;
  if (availableKind === "omitted") {
    if (assets.has("harnesses")) deferNow("harnesses overlay");
    checkFastTierConfig(caller, lexicalAssets);
    checkUnscopedCapabilityProviders(assets, caller);
  }
  const layout = preference(assets, "ledger.layout");
  checkProbeLayout(ledger, layout, "refuse");
}
