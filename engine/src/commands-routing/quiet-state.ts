// The state an argument refusal may be answered over: no assets.yaml at all, or a plain one with
// nothing beside it that Python reads before it refuses.
import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import * as models from "../reviewer-selection/entry.ts";
import { assetsPresent, hasLedger, plainAssets } from "./assets-shape.ts";
import { requireEmptySandbox } from "./inputs.ts";
import { deferNow, finish, handled, type RoutingEnv } from "./types.ts";

/** `resolve` drops a `..` the disk follows through a link; Python opens the path as written. */
export function requirePlainPath(env: RoutingEnv): void {
  const given = env.assetsPath;
  // Python expands a `~` for the plans directory only.
  if (given.startsWith("~") || given.endsWith("/"))
    finish(
      handled(1, [
        "error: invalid assets path",
        "action: specify an explicit assets file path and rerun",
      ]),
    );
  if (given.split("/").includes("..") || env.cwd.split("/").includes(".."))
    deferNow("assets path form");
}

/** Without assets.yaml Python still reads the ledger's history beside it. */
function requireNoHistory(home: string): void {
  if (lstatSync(home, { throwIfNoEntry: false }) !== undefined && hasLedger(home))
    deferNow("ledger history needs Python");
}

export function requireQuietState(env: RoutingEnv): void {
  requirePlainPath(env);
  try {
    const home = dirname(resolve(env.cwd, env.assetsPath));
    // A plan can pause the item; a local catalog changes what a model id resolves to.
    for (const name of ["plans", "catalog.local.yaml"])
      if (lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined)
        deferNow("plans or a local catalog need Python");
    if (!assetsPresent(env)) {
      requireEmptySandbox(env);
      requireNoHistory(home);
      return;
    }
    // Duplicate provider IDs and aliases are refused while Python builds the harness view.
    models.checkView(plainAssets(env));
  } catch (error) {
    if (error instanceof models.Defer) deferNow(error.message);
    if (error instanceof Error && "code" in error) deferNow("state Python cannot read");
    throw error;
  }
}

export function hasEscalationHost(env: RoutingEnv): boolean {
  requirePlainPath(env);
  try {
    const home = dirname(resolve(env.cwd, env.assetsPath));
    return (
      lstatSync(resolve(env.cwd, env.assetsPath), { throwIfNoEntry: false }) !== undefined &&
      ["plans", "catalog.local.yaml"].some(
        (name) => lstatSync(join(home, name), { throwIfNoEntry: false }) !== undefined,
      )
    );
  } catch {
    return deferNow("state Python cannot read");
  }
}
