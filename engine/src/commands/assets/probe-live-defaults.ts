import { accessSync, constants, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { loadCatalog } from "../../reviewer-selection/catalog.ts";
import { skillFile } from "../../skill-dir.ts";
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
  const stat = (path: string) => statSync(resolve(cwd, path), { throwIfNoEntry: false });
  return {
    dirExists: (path) => stat(path)?.isDirectory() === true,
    fileExists: (path) => stat(path)?.isFile() === true,
    hasAgy: () =>
      resolveAgy({ cwd, env, home: undefined }, (path) => {
        try {
          accessSync(path, constants.X_OK);
          return statSync(path).isFile();
        } catch {
          return false;
        }
      }) !== undefined,
  };
}

export function defaultSamplers(env: Env): ProbeSamplers {
  return { codex: (cfg, now, context) => probeCodex(cfg, now, context, env) };
}
export {
  type QuotaSampleSink,
  ledgerPath,
  planQuotaHistory,
  flushSamples,
} from "./probe-sample-sink.ts";
