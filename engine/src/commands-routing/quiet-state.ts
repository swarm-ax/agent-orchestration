// The state an argument refusal may be answered over: no assets.yaml at all, or a plain one with
// nothing beside it that Python reads before it refuses.
import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import * as models from "../reviewer-selection/entry.ts";
import { assetsPresent, plainAssets } from "./assets-shape.ts";
import { requireEmptySandbox } from "./inputs.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export function requireQuietState(env: RoutingEnv): void {
  if (!assetsPresent(env)) {
    requireEmptySandbox(env);
    return;
  }
  // Python expands a `~` for the plans directory only.
  if (env.assetsPath.startsWith("~")) deferNow("assets path form");
  try {
    const home = dirname(resolve(env.cwd, env.assetsPath));
    // A plan can pause the item; a local catalog changes what a model id resolves to.
    for (const name of ["plans", "catalog.local.yaml"])
      if (lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined)
        deferNow("plans or a local catalog need Python");
    // Duplicate provider IDs and aliases are refused while Python builds the harness view.
    models.checkView(plainAssets(env));
  } catch (error) {
    if (error instanceof models.Defer) deferNow(error.message);
    if (error instanceof Error && "code" in error) deferNow("state Python cannot read");
    throw error;
  }
}
