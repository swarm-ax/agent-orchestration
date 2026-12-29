// `board_ranking` for `board_cmd`: the recurring and quiet lines and the filing proposal. A forge
// cache and `--reconcile` defer before this, and so does a `--mine` view that would rank.
import { dirname, join, resolve } from "node:path";

import { assetsText, backlogRows } from "../../backlog/host-files.ts";
import { openPlans } from "../../host/plans.ts";
import type { AssetsView } from "../../host/types.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { boardRanking } from "./board-ranking.ts";
import type { Rank } from "./board-view.ts";
import { checkPriorityPolicy, quietRows } from "./extras-ledger.ts";
import { planStamps, type BoardEnv } from "./sandbox.ts";

type Ask = {
  pdir: string;
  /** The ledger holds a row the ranking counts. */
  evidence: boolean;
  full: boolean;
};

/** Call before the board reads its plans: the ranking reads them again. */
export function boardBacklog(env: BoardEnv, assets: AssetsView | undefined, ask: Ask): Rank {
  const seen = ask.evidence ? planStamps(ask.pdir) : "";
  return (plans, now) => {
    // Without ledger evidence or a forge cache, a view that does not defer prints no line.
    if (!ask.evidence) return { lines: [], proposal: null };
    checkPriorityPolicy(env);
    const assetsPath = resolve(env.cwd, env.assetsPath);
    const vars = env.env ?? process.env;
    const at = parseInstant(now)?.micros ?? deferNow("time needs Python");
    const rows = backlogRows(join(dirname(assetsPath), "ledger.jsonl"));
    // A model event appended since the first ledger read is among these rows.
    quietRows(
      rows.map(({ row }) => row),
      at / 1e6,
    );
    const input = { cwd: env.cwd, assetsPath: env.assetsPath, env: vars };
    const records =
      plans.length === 0 ? [] : (openPlans(input, assets, ask.pdir, "backlog").plans ?? []);
    if (planStamps(ask.pdir) !== seen) deferNow("a plan changed while the board was read");
    const { lines, proposal } = boardRanking({
      entries: rows.map(({ line, row }) => [line - 1, row] as const),
      ledgerSources: new Map(rows.map(({ line, source }) => [line - 1, source])),
      plans: new Map(
        records
          .filter((plan) => plan.span && !plan.closed)
          .map((plan) => [plan.slug, [plan, {}] as const]),
      ),
      assetsText: assetsText(assetsPath),
      now: at,
      options: { reconcile: false },
      flags: { full: ask.full },
      locale: vars,
    });
    return { lines, proposal };
  };
}
