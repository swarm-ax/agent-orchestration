// Read-only host state loader for plain `orch.py defer` (no writes before verdict).
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { checkedAssets } from "../commands/ops/check.ts";
import { createReadJournal, type ReadJournal } from "../commands/review/entry-e1.ts";
import type { YamlMap } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { loadSelectLedger, saveArchiveCache } from "./select-ledger.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export { saveArchiveCache };

export type { YamlMap };

export function loadDeferHost(
  present: boolean,
  env: RoutingEnv,
): {
  folder: string;
  assetsMap: YamlMap | null;
  assetsText: string;
  catalog: models.Catalog;
  loaded: Pick<ReturnType<typeof loadSelectLedger>, "rows" | "pending">;
  plansDir: string;
  journal: ReadJournal;
} {
  const assetsFull = resolve(env.cwd, env.assetsPath);
  const folder = dirname(assetsFull);
  if (lstatSync(join(folder, "catalog.local.yaml"), { throwIfNoEntry: false }) !== undefined)
    deferNow("catalog.local.yaml digest needs Python");
  const checked = present ? checkedAssets(assetsFull, 0, false) : undefined;
  const assetsMap = checked?.assets ?? null;
  const assetsText = present ? readFileSync(assetsFull, "utf8") : "";
  const catalog =
    checked?.local?.catalog ??
    models.loadCatalog(skillFile("catalog.yaml"), assetsFull, () => undefined);
  const journal = createReadJournal();
  const loaded = present ? loadSelectLedger(folder, env.env, journal) : { rows: [], pending: [] };
  return {
    journal,
    folder,
    assetsMap,
    assetsText,
    catalog,
    loaded,
    plansDir: join(folder, "plans"),
  };
}
