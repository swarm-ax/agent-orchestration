import { accessSync, constants, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadCatalog } from "../../reviewer-selection/catalog.ts";
import { skillFile } from "../../skill-dir.ts";
import * as store from "../ledger/store.ts";
import { yamlToPlain, type Env, type EnvProbes, type ProbeSamplers } from "./probe-live-args.ts";
import { probeAntigravity } from "./probe-sampler-antigravity.ts";
import { probeClaude } from "./probe-sampler-claude.ts";
import { probeCodex } from "./probe-sampler-codex.ts";

export { appendQuotaSamples } from "./probe-sample-sink.ts";

export function environmentProbes(env: Env): EnvProbes {
  const stat = (path: string) => statSync(path, { throwIfNoEntry: false });
  return {
    dirExists: (path) => stat(path)?.isDirectory() === true,
    fileExists: (path) => stat(path)?.isFile() === true,
    hasAgy: () =>
      (env.PATH ?? "/bin:/usr/bin").split(":").some((dir) => {
        if (!dir) return false;
        const path = join(dir, "agy");
        try {
          accessSync(path, constants.X_OK);
          return stat(path)?.isFile() === true;
        } catch {
          return false;
        }
      }),
  };
}

export function defaultSamplers(env: Env, assets: string, saved: boolean): ProbeSamplers {
  return {
    codex: (cfg, now, context) => probeCodex(cfg, now, context, env),
    claude: (cfg, now, context) => probeClaude(cfg, now, context, { env }),
    antigravity: (cfg, now, context) => {
      const path = skillFile("catalog.yaml");
      // Python seeds new assets in an empty location for unsaved probes.
      const catalog = existsSync(path)
        ? yamlToPlain(loadCatalog(path, assets, saved ? undefined : () => undefined))
        : undefined;
      return probeAntigravity(cfg, now, context, { env, catalog });
    },
  };
}

// Repeat the sink's read-only checks before taking the assets lock. The sink
// checks again at append time, when a failure can only produce an advisory.
export function canAppendSamples(ledger: string, env: Env): boolean {
  const real = store.ledgerPath(ledger, true);
  store.appendPreflight(real);
  if (existsSync(dirname(real)) && (store.rolledUp(real) || store.hasOddArchive(real)))
    return false;
  const host = store.prepareHostId(env);
  return (
    host.value !== undefined ||
    (process.env.PATH ?? "/bin:/usr/bin").split(":").every((dir) => dir.startsWith("/"))
  );
}
