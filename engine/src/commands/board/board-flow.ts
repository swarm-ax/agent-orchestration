import { resolve } from "node:path";

import type { AssetsView } from "../../host/types.ts";
import { isDict } from "../landing/forge/py-json.ts";
import { readCache } from "../plans/forge-file.ts";
import { forgeOpts } from "./board-reconcile-flow.ts";
import type { Flow } from "./board-view.ts";
import { boardLines } from "./issue-flow.ts";
import { forgeCachePath, type BoardEnv } from "./sandbox.ts";

export function boardFlow(
  env: BoardEnv,
  assets: AssetsView | undefined,
  repo: string | true | undefined,
): Flow {
  const opts = forgeOpts(assets?.raw);
  const assetsPath = resolve(env.cwd, env.assetsPath);
  return (plans, now) => {
    const flows = readCache(forgeCachePath(env.cwd, env.assetsPath)).get("_board_issue_flow");
    return boardLines({
      assetsPath,
      cached: isDict(flows) ? flows : new Map(),
      forgeRepo: typeof repo === "string" ? repo : undefined,
      records: plans.map(({ head = [] }) => ({ plain: head, span: [0, head.length] })),
      now: Math.round(now * 1e6),
      issueGrowthDays: opts.issueGrowthDays,
      forgeCacheTtlSeconds: opts.ttlSeconds,
      reconcile: false,
    });
  };
}
