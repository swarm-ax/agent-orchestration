import { existsSync, statSync } from "node:fs";

import { loadCatalog } from "../../reviewer-selection/catalog.ts";
import { skillFile } from "../../skill-dir.ts";
import { pyJoin } from "../shared/paths.ts";
import { resolveAgy } from "./probe-agy.ts";
import type { Env, EnvProbes, ProbeSamplers } from "./probe-live-args.ts";
import { probeCodex } from "./probe-sampler-codex.ts";

export * from "./probe-capabilities.ts";
export { orchCommandWords } from "../shared/orch-command.ts";
export { rotateAt } from "../ledger/log-assets.ts";
export { prepareTargets } from "./probe-targets.ts";
export { fastTierLines, fastTierReport } from "./probe-fast-report.ts";
export { fastTierDefaults, resolvePoolId, type FastTierDefault } from "./probe-fast-tier.ts";
export { readyProbe, collectProbeResults } from "./probe-barrier.ts";

export function loadCatalogOrEmpty(
  catalogPath: string | undefined,
  assetsPath: string,
  saved = true,
): ReturnType<typeof loadCatalog> | undefined {
  const path = catalogPath ?? skillFile("catalog.yaml");
  if (!existsSync(path)) return new Map([["models", []]]);
  try {
    return loadCatalog(path, assetsPath, saved ? undefined : () => undefined);
  } catch {
    return undefined;
  }
}

export function environmentProbes(env: Env, cwd = process.cwd()): EnvProbes {
  const stat = (path: string) => {
    try {
      return statSync(pyJoin(cwd, path), { throwIfNoEntry: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      return undefined;
    }
  };
  return {
    dirExists: (path) => stat(path)?.isDirectory() === true,
    fileExists: (path) => stat(path)?.isFile() === true,
    hasAgy: () => resolveAgy({ cwd, env, home: undefined }) !== undefined,
  };
}

export function defaultSamplers(env: Env): ProbeSamplers {
  return { codex: (cfg, now, context) => probeCodex(cfg, now, context, env) };
}
export { type QuotaSampleSink, planQuotaHistory, flushSamples } from "./probe-sample-sink.ts";
