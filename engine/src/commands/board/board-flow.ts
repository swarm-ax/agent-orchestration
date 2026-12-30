// `orch_issue_flow.board_lines` for `board_cmd`. A forge cache and a linked assets file defer
// before this, so every repository shows its manual query and no growth action.
import { resolve } from "node:path";

import type { AssetsView } from "../../host/types.ts";
import { forgeOpts } from "./board-reconcile-flow.ts";
import type { Flow } from "./board-view.ts";
import { boardLines } from "./issue-flow.ts";
import type { BoardEnv } from "./sandbox.ts";

export function boardFlow(env: BoardEnv, assets: AssetsView | undefined): Flow {
  return (plans, now) => {
    const { lines } = boardLines({
      assetsPath: resolve(env.cwd, env.assetsPath),
      records: plans.map(({ head = [] }) => ({ plain: head, span: [0, head.length] })),
      now: Math.round(now * 1e6),
      issueGrowthDays: forgeOpts(assets?.raw).issueGrowthDays,
      forgeCacheTtlSeconds: 0,
      reconcile: false,
    });
    return lines;
  };
}
