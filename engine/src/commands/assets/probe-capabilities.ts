import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import { probeCapabilityLines } from "../../outcomes/capabilities.ts";
import { deferNow } from "../shared/result.ts";
import { checkUnscopedCapabilityProviders, hasFastTierDefault } from "./probe-accounts.ts";
import { catalogPathFromCwd, collapseParents } from "./probe-caller.ts";
import { requireReadOnlyCapabilityAssets } from "./probe-capability-file.ts";
import type { probeClock } from "./probe-clock.ts";
import { checkProbeLayout, LEDGER_ADVISORY, readEvidence } from "./probe-evidence.ts";
export { checkProbeLayout };
export { readCapabilityAssets } from "./probe-capability-file.ts";

export type ProbeCapabilitiesOptions = {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
};

const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const nonempty = (value: string | undefined): string | undefined =>
  value === "" ? undefined : value;

function checkFastTierConfig(
  cwd: string,
  home: string,
  env: NonNullable<ProbeCapabilitiesOptions["env"]>,
  assets: string,
): void {
  for (const [override, defaultDir, file, backend] of [
    [env.CODEX_HOME, ".codex", "config.toml", "codex"],
    [env.CLAUDE_CONFIG_DIR, ".claude", "settings.json", "claude"],
  ] as const) {
    const configured = nonempty(override);
    const dir = configured ?? `${home}/${defaultDir}`;
    if (dir.startsWith("~")) deferNow("fast-tier config path needs Python resolution");
    const path = collapseParents(`${catalogPathFromCwd(cwd, dir)}/${file}`);
    let present: boolean;
    try {
      present = exists(path);
    } catch {
      deferNow("fast-tier config access needs Python");
    }
    if (present && hasFastTierDefault(path, backend, assets))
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
      if (cachePresent || p.fresh) requireReadOnlyCapabilityAssets(raw, snapshot, pendingWork());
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
  caller: {
    env: NonNullable<ProbeCapabilitiesOptions["env"]>;
    home: string;
    cwd: string;
    raw: string;
    ledger: string | undefined;
  },
): void {
  if (availableKind === undefined) return;
  if (availableKind === "omitted") {
    if (assets.has("harnesses")) deferNow("harnesses overlay");
    checkFastTierConfig(caller.cwd, caller.home, caller.env, caller.raw);
    checkUnscopedCapabilityProviders(assets, caller.env, caller.home);
  }
  const layout = preference(assets, "ledger.layout");
  checkProbeLayout(
    caller.ledger ?? join(dirname(resolve(caller.raw)), "ledger.jsonl"),
    layout,
    "refuse",
  );
}
