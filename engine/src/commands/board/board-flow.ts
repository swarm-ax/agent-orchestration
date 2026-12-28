// `orch_issue_flow.board_lines` for `board_cmd`. A forge cache and a linked assets file defer
// before this, so every repository shows its manual query and no growth action.
import { resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import type { Flow } from "./board-view.ts";
import { boardLines } from "./issue-flow.ts";
import type { BoardEnv } from "./sandbox.ts";

const GROWTH_DAYS = 3;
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
      issueGrowthDays: GROWTH_DAYS,
      forgeCacheTtlSeconds: 0,
      reconcile: false,
    });
    const days =
      assets === undefined ? undefined : preference(assets.raw, "board.issue_growth_days");
    // A window past a week moves the date the manual query asks for.
    const short = days === undefined || days === null || (typeof days === "number" && days <= 7);
    if (lines.length > 0 && !short) deferNow("board.issue_growth_days needs Python");
    return lines;
  };
}
