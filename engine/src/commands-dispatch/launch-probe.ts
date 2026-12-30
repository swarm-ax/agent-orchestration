// What Python's `launch` does between its spec checks and its ranking: `_launch_probe_notes`, the
// live `probe` with its output hidden, and the assets it ranks from afterwards (#618).
// Python saves the probe before it ranks. Natively nothing is saved until the launch has decided
// its result, so a launch that defers leaves the assets and the quota history as they were.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { defaultSamplers, prepareLiveProbe } from "../commands/assets/entry-probe-live.ts";
import { loadAssets, type YamlMap } from "../core/entry.ts";
import type { BriefOptions } from "./launch-compiled.ts";
import { finishCheckedStaticProbe, hasCodexHome } from "./launch-execution.ts";
import { validateRawOffers } from "./launch-resolve-options.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import { deferNow, type DispatchEnv, type DispatchResult } from "./result.ts";

export type LaunchProbeInput = {
  spec: ParsedLaunchSpec;
  cliAvailable: string | undefined;
  cliHarness: string | undefined;
  /** Providers `Review-skip` removed; Python probes only what is left. */
  excluded: readonly string[];
  env: DispatchEnv;
  options: BriefOptions;
};

export type LaunchProbe = {
  /** The assets that rank and build this launch. */
  assets: YamlMap;
  /** For `loadSelectHost` when the file on disk is not yet what Python would rank from. */
  assetsText: string | undefined;
  /** Go before every other note of the launch. */
  notes: readonly string[];
  /** Call before the launch writes anything; defers when the probe cannot be saved. */
  settle: () => void;
  /**
   * Call on a resolution refusal, before formatting it. Python records a held gate for one that
   * names a reason, which the native launch does not write yet, so it defers.
   */
  refused: (refusal: { gateReason?: string | undefined }) => void;
  /** Pass every result through: a refusal or a preview keeps the probe Python ran. */
  finish: (result: DispatchResult) => DispatchResult;
};

const NO_ASSETS_NOTE = "note: no assets file: probe skipped (run orch.py probe --init)";
// Ranks like Python's `assets = None`: no provider is configured.
const NO_ASSETS_TEXT = "version: 1\nproviders: []\n";
const asIs = (result: DispatchResult): DispatchResult => result;
const held = (refusal: { gateReason?: string | undefined }): void => {
  if (refusal.gateReason !== undefined) deferNow("held launch gate needs Python");
};

function isStaticProvider(item: unknown): boolean {
  if (!(item instanceof Map)) return false;
  const status: unknown = item.get("status");
  if (item.has("probe") || (status !== undefined && status !== "ok")) return false;
  const groups: unknown = item.get("groups");
  return (
    !Array.isArray(groups) ||
    groups.every(
      (g) => g instanceof Map && (g.get("status") === undefined || g.get("status") === "ok"),
    )
  );
}

/** Assets the native launch already answers for without running a probe. */
function isStaticLaunch(assets: YamlMap, env: DispatchEnv): boolean {
  const approvals = assets.get("approvals");
  const providers = assets.get("providers");
  if (hasCodexHome(env)) return false;
  if (Array.isArray(approvals) && approvals.length > 0) return false;
  return !Array.isArray(providers) || providers.every(isStaticProvider);
}

function readAssets(path: string, text?: string): YamlMap {
  const loaded = loadAssets(
    path,
    (file) => {
      if (text !== undefined && file === path) return Buffer.from(text, "utf8");
      return existsSync(file) ? readFileSync(file) : undefined;
    },
    true,
  );
  return loaded.ok ? loaded.assets : deferNow("launch assets need Python");
}

function liveProbe(input: LaunchProbeInput, offers: readonly string[]): LaunchProbe {
  const { cliHarness, env, options } = input;
  const named = options.capabilities === true ? "t3" : undefined;
  const harness = cliHarness === undefined || cliHarness === "" ? named : cliHarness;
  const base = env.env ?? process.env;
  const vars = harness === undefined ? base : { ...base, AGENT_ORCHESTRATION_HARNESS: harness };
  const stamp = options.clock?.stamp;
  const probe = prepareLiveProbe(
    [
      `--assets=${env.assetsPath}`,
      `--available=${offers.join(",")}`,
      ...(stamp === undefined ? [] : [`--now=${stamp}`]),
    ],
    // `--available` alone would sample only Codex; Python's launch samples every offered pool.
    { cwd: env.cwd, env: vars, samplers: defaultSamplers(vars, env.assetsPath, true) },
  );
  let saved = false;
  const settle = (): void => {
    if (saved) return;
    if (!probe.commit()) deferNow("probe results could not be saved");
    saved = true;
  };
  return {
    assets: readAssets(env.assetsPath, probe.assetsText),
    assetsText: probe.assetsText,
    notes:
      probe.exitCode === 0
        ? []
        : [`note: probe failed (exit ${probe.exitCode}); resolving on the last known quota`],
    settle,
    refused: held,
    finish: (result) => {
      if (result.status === "handled") settle();
      return result;
    },
  };
}

/**
 * Probe what launch is about to rank. Call it after every check Python makes before its probe
 * (spec, pause, plan, `Review-skip`) and before model resolution. A deferral is thrown.
 * Sampling may refresh the usage cache; the assets and the quota history wait for `settle`.
 */
export function probeLaunch(input: LaunchProbeInput): LaunchProbe {
  const { spec, cliAvailable, excluded, env } = input;
  if (!existsSync(resolve(env.cwd, env.assetsPath))) {
    return {
      assets: new Map(),
      assetsText: NO_ASSETS_TEXT,
      notes: [NO_ASSETS_NOTE],
      settle: () => {},
      refused: held,
      finish: asIs,
    };
  }
  const saved = readAssets(env.assetsPath);
  const unprobed: LaunchProbe = {
    assets: saved,
    assetsText: undefined,
    notes: [],
    settle: () => finishCheckedStaticProbe(env),
    // Static assets keep the answer the native launch already gave.
    refused: () => {},
    finish: asIs,
  };
  const raw = validateRawOffers(cliAvailable, spec.available);
  // A malformed offer is refused before Python reaches its probe.
  if (!Array.isArray(raw) || isStaticLaunch(saved, env)) return unprobed;
  const offers = raw.filter((pair) => !excluded.includes(pair.slice(0, pair.indexOf(":"))));
  if (offers.length === 0) deferNow("probe with no offer left needs Python");
  return liveProbe(input, offers);
}
