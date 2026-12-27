// Read-only host state loader for plain `orch.py defer` (no writes before verdict).
import { dirname, join, resolve } from "node:path";

import { requireNoPause } from "../commands-dispatch/pause-check.ts";
import type { YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { projectSelectionAssets } from "./implementer-host.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import { selectJournal } from "./select-journal.ts";
import { saveArchiveCache } from "./select-ledger.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export { saveArchiveCache };

function copyMapping(source: YamlMap): YamlMap {
  const copy: YamlMap = new Map();
  for (const [key, value] of source) copy.set(key, value);
  return copy;
}

export function loadDeferHost(
  present: boolean,
  env: RoutingEnv,
  ref: string,
  now: SelectHost["now"],
): SelectHost & { folder: string; assetsMap: YamlMap | null; assetsText: string } {
  const assetsFull = resolve(env.cwd, env.assetsPath);
  const folder = dirname(assetsFull);
  const inputs = selectJournal();
  if (present) {
    let original: YamlMap | null = null;
    const host = loadSelectHost(env, "", undefined, {
      inputs,
      project: (assets) => {
        // The check projection flattens aliases and drops receipt preferences. The digest
        // and gate writer use the original YAML, including fields that do not affect ranking.
        original = copyMapping(assets);
        const prefs = assets.get("preferences");
        const pools = assets.get("providers");
        if (prefs instanceof Map) original.set("preferences", copyMapping(prefs));
        if (Array.isArray(pools))
          original.set(
            "providers",
            pools.map((pool) => (pool instanceof Map ? copyMapping(pool) : pool)),
          );
        return projectSelectionAssets(assets);
      },
    });
    if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
    requireNoPause(host.plansDir, ref, undefined, ref, undefined, host.journal);
    const assetsText = inputs.read(assetsFull, 1 << 20) ?? deferNow("state Python cannot read");
    return { ...host, now, folder, assetsMap: original, assetsText };
  }
  const catalog = models.loadCatalog(skillFile("catalog.yaml"), assetsFull, () => undefined);
  return {
    assets: new Map(),
    assetsMap: null,
    assetsText: "",
    resolve: models.resolver(catalog),
    now,
    journal: inputs.journal,
    folder,
    catalog,
    rows: [],
    unranked: [],
    pending: [],
    plansDir: join(folder, "plans"),
  };
}
