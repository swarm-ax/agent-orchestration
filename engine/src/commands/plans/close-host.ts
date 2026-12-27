import { dirname, isAbsolute, join, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { defaultStatePrefixes, fold } from "../../plan-catalog/states.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";
import { checkPolicy, type Host } from "./host.ts";
import { requireSandbox, type Plan, type PlansEnv } from "./plan-file.ts";
import { openRequests } from "./records.ts";
import { validPrefixes } from "./state-prefixes.ts";

export function closeOptions(env: PlansEnv): Pick<Host, "prefixes" | "folded" | "unblocks"> {
  const path = resolve(env.cwd, env.assetsPath);
  if (isAbsent(path)) {
    requireSandbox(env, true);
    return { prefixes: defaultStatePrefixes, folded: fold(defaultStatePrefixes), unblocks: true };
  }
  const { board, raw } = openAssets(env);
  checkPolicy(env);
  const prefixes = preference(raw, "board.state_prefixes");
  if (prefixes !== undefined && validPrefixes(prefixes) === undefined)
    deferNow("custom plan states need Python");
  const evidence = preference(raw, "evidence_store");
  if (evidence !== undefined && evidence !== null) deferNow("an evidence store may be on PATH");
  return board;
}

/** Python can retire receipts or consult cached forge state inside the Items lock. */
export function requireQuiet(env: PlansEnv, plan: Plan, items: ReadonlySet<string>): void {
  const cache = join(dirname(realPathOf(resolve(env.cwd, env.assetsPath))), ".forge-states.json");
  if (openRequests(plan.path).some((request) => items.has(request.item)) || !isAbsent(cache))
    deferNow("dispatch receipts or the forge cache present");
  const dirs = (env.env.PATH ?? "").split(":");
  if (dirs.some((dir) => !isAbsolute(dir) || !isAbsent(join(dir, "swarmready"))))
    deferNow("an evidence store may be on PATH");
}
