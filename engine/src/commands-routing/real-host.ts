// What `select` and `defer` read on a host with assets.yaml before they refuse their arguments:
// the pause scan, the assets checks, the local catalog, the repository policy and the ledger file.
import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { isAbsent } from "../commands/shared/sandbox.ts";
import { openAssets } from "../host/assets.ts";
import type { AssetsView } from "../host/types.ts";
import { hasLedger, requireReadablePolicy } from "./assets-shape.ts";
import { requireNoPause } from "./pause-scan.ts";
import { requireQuietAssets } from "./quiet-assets.ts";
import { requirePlainPath } from "./quiet-state.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

/**
 * Defers unless Python reaches the argument refusals in silence. `pairs` are the offers it reads
 * through the alias view; `pausedRef` is the item its pause scan looks for.
 */
export function requireRefusalHost(
  env: RoutingEnv,
  pairs: readonly string[],
  also: { pausedRef?: string; select?: boolean },
): AssetsView {
  requirePlainPath(env);
  try {
    const path = resolve(env.cwd, env.assetsPath);
    const view = openAssets({ cwd: env.cwd, assetsPath: env.assetsPath, env: env.env });
    requireQuietAssets(view.raw, path);
    // An alias that names two pools drops or refuses an offer.
    for (const pair of ["", ...pairs]) view.canonicalProvider(pair.split(":")[0] ?? "");
    if (also.select === true) {
      if (env.repoRoot === "") deferNow("checkout root");
      requireReadablePolicy(env.repoRoot);
      // Python reads the ledger before a `select` refusal, and writes its selection cache.
      if (hasLedger(dirname(path))) deferNow("Python writes the selection cache first");
    }
    const ledger = join(dirname(path), "ledger.jsonl");
    if (!isAbsent(ledger) && !lstatSync(ledger).isFile())
      deferNow("the ledger is not a plain file");
    if ((also.pausedRef ?? "") !== "") requireNoPause(dirname(path), also.pausedRef ?? "");
    return view;
  } catch (error) {
    // The host layer's defer is the shared one, and a failed read is Python's to report.
    return deferNow(error instanceof Error ? error.message : "state Python cannot read");
  }
}
