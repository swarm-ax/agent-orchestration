import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { assetsPath } from "../../core/entry.ts";
import { probeCapabilityLines } from "../../outcomes/capabilities.ts";
import { deferNow, guarded, type CommandResult } from "../shared/result.ts";
import {
  catalogPathFromCwd,
  collapseParents,
  commitCapabilityAssets,
  hasFastTierDefault,
  planCapabilityAssets,
} from "./probe-capability-assets.ts";
import { requireReadOnlyCapabilityAssets } from "./probe-capability-file.ts";
import { probeClock } from "./probe-clock.ts";
import { ACTION, readEvidence } from "./probe-evidence.ts";

export type ProbeCapabilitiesOptions = {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
};

const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const nonempty = (value: string | undefined): string | undefined =>
  value === "" ? undefined : value;

function fileArg(cwd: string, given: string): string {
  // Node's folder and basename helpers normalize some spellings that the OS resolves component by component.
  if (!isAbsolute(cwd) || given.startsWith("//") || given.endsWith("/") || given.includes("\ufffd"))
    deferNow("probe path needs Python");
  if (given === "." || given.endsWith("/.")) deferNow("probe path needs Python path resolution");
  return collapseParents(catalogPathFromCwd(cwd, given));
}

function checkFastTierConfig(
  cwd: string,
  home: string | undefined,
  env: NonNullable<ProbeCapabilitiesOptions["env"]>,
  assets: string,
): void {
  for (const [override, defaultDir, file, backend] of [
    [env.CODEX_HOME, ".codex", "config.toml", "codex"],
    [env.CLAUDE_CONFIG_DIR, ".claude", "settings.json", "claude"],
  ] as const) {
    const configured = nonempty(override);
    if (configured === undefined && home === undefined) deferNow("fast-tier config needs HOME");
    const dir = configured ?? `${home ?? ""}/${defaultDir}`;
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

/** Capability evidence and provably missing accounts, without sampling or editing assets. */
export function runParsedProbeCapabilities(
  argv: readonly string[],
  p: {
    assets: string | undefined;
    ledger: string | undefined;
    now: string | undefined;
    full: boolean;
    fresh: boolean;
  },
  options?: ProbeCapabilitiesOptions,
): CommandResult {
  return guarded(() => {
    const env = options?.env ?? process.env;
    const cwd = options?.cwd ?? process.cwd();
    const resolved = probeClock(p.now, env, new Date());
    const stamps = new Map<string, bigint>();
    const home = nonempty(options?.home ?? env.HOME);
    const givenAssets = p.assets ?? nonempty(env.AGENT_ORCHESTRATION_ASSETS);
    if (givenAssets === undefined && home === undefined) deferNow("default assets need HOME");
    const assets = fileArg(cwd, givenAssets ?? assetsPath(env, home ?? ""));
    checkFastTierConfig(cwd, home, env, assets);
    const beside = dirname(resolve(assets));
    const full = p.full;
    const clock = { seconds: resolved.seconds, ms: resolved.now.ms };
    const givenLedger = p.ledger;
    const ledger =
      givenLedger === undefined ? join(beside, "ledger.jsonl") : fileArg(cwd, givenLedger);
    const plan = planCapabilityAssets(assets, env, clock, full, ledger, home);
    const { rows, cachePresent } = readEvidence(ledger, {
      useCache: env.AO_LEDGER_CACHE !== "0",
      fresh: p.fresh,
      pendingWork: plan.count > 0 || plan.bytes !== undefined,
      stamps,
      wallClockMs: resolved.wall ? clock.ms : undefined,
    });
    if (cachePresent || p.fresh) requireReadOnlyCapabilityAssets(assets, plan);
    const lines = probeCapabilityLines(rows, {
      asOf: resolved.micros,
      stamps,
      full,
    });
    const n = plan.count;
    const action = n
      ? `action: probed ${n} provider(s) (${n} unverified); run select to apply them`
      : ACTION;
    return commitCapabilityAssets(assets, plan, argv, [...plan.messages, ...lines, action]);
  });
}
