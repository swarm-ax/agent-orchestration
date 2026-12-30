// `orch_issue_flow.board_lines` for `board_cmd`. A forge cache and a linked assets file defer
// before this, so every repository shows its manual query and no growth action.
import { resolve } from "node:path";

import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { forgeOpts } from "./board-reconcile-flow.ts";
import type { Flow } from "./board-view.ts";
import { boardLines } from "./issue-flow.ts";
import type { BoardEnv } from "./sandbox.ts";

// Python's `str.strip` also removes these; the header reader strips ASCII only.
const WIDE_SPACE = pythonRegex(
  String.raw`[\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`,
);

export function boardFlow(env: BoardEnv, assets: AssetsView | undefined): Flow {
  return (plans, now) => {
    if (plans.some(({ head = [] }) => head.some((line) => WIDE_SPACE.test(line))))
      deferNow("non-ASCII space in a plan header");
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
