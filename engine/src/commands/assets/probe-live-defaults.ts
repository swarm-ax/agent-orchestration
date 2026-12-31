import { accessSync, constants, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { loadCatalog } from "../../reviewer-selection/catalog.ts";
import { skillFile } from "../../skill-dir.ts";
import { ROTATE_BYTES } from "../ledger/store.ts";
import { yamlToPlain, type Env, type EnvProbes, type ProbeSamplers } from "./probe-live-args.ts";
import { probeAntigravity } from "./probe-sampler-antigravity.ts";
import { probeClaude } from "./probe-sampler-claude.ts";
import { probeCodex } from "./probe-sampler-codex.ts";

export * from "./probe-capabilities.ts";
export { orchCommandWords } from "../shared/orch-command.ts";
export { fixedClockWriteNote } from "../ledger/write-policy.ts";
export { fastTierLines, fastTierReport } from "./probe-fast-report.ts";
export { fastTierDefaults, resolvePoolId, type FastTierDefault } from "./probe-fast-tier.ts";
export { appendQuotaSamples, preflightQuotaSamples } from "./probe-sample-sink.ts";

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
    hasAgy: () => {
      if (env.PATH === "") return false;
      return (env.PATH ?? "/bin:/usr/bin").split(":").some((dir) => {
        const path = resolve(cwd, dir, "agy");
        try {
          accessSync(path, constants.X_OK);
          return stat(path)?.isFile() === true;
        } catch {
          return false;
        }
      });
    },
  };
}

export function defaultSamplers(
  env: Env,
  assets: string,
  saved: boolean,
  localOnly = false,
  catalogPath?: string,
): ProbeSamplers {
  const local: ProbeSamplers = { codex: (cfg, now, context) => probeCodex(cfg, now, context, env) };
  if (localOnly) return local;
  return {
    ...local,
    claude: (cfg, now, context) => probeClaude(cfg, now, context, { env }),
    antigravity: (cfg, now, context) => {
      const path = catalogPath ?? skillFile("catalog.yaml");
      // Python seeds new assets in an empty location for unsaved probes.
      const catalog = existsSync(path)
        ? yamlToPlain(loadCatalog(path, assets, saved ? undefined : () => undefined))
        : { models: [] };
      return probeAntigravity(cfg, now, context, { env, catalog });
    },
  };
}

// YAML decoding alone cannot distinguish an integer from an integral float.
const ODD_ROTATE = pythonRegex(
  String.raw`^[^#\n]*rotate_bytes(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?=[#,}\r\n]|$))`,
  "m",
);
export function supportsRotation(value: unknown, text: string): boolean {
  return value === undefined || (value === ROTATE_BYTES && !ODD_ROTATE.test(text));
}
