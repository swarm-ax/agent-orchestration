// `board_ranking` for `board_cmd`: the recurring, `--mine` and quiet lines and the filing
// proposal. A forge cache and `--reconcile` defer before this.
import { dirname, join, resolve } from "node:path";

import { assetsText, backlogRows } from "../../backlog/host-files.ts";
import { openPlans } from "../../host/plans.ts";
import type { AssetsView } from "../../host/types.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { boardRanking } from "./board-ranking.ts";
import type { Rank } from "./board-view.ts";
import { checkPriorityPolicy } from "./extras-worktree.ts";
import type { BoardEnv } from "./sandbox.ts";

type Ask = {
  pdir: string;
  /** The ledger holds a row the ranking counts. */
  evidence: boolean;
  /** The `--mine` owner, whose open plans are the only ones ranked. */
  mine: string | undefined;
  priorityEnabled: boolean;
  full: boolean;
};

type Plan = Parameters<Rank>[0][number];

/** `_board_records`: the open plans, of the owner with `--mine`. */
const listed = (plan: Plan, mine: string | undefined): boolean =>
  plan.span && !plan.closed && (mine === undefined || plan.owner === mine);

/** A row the `--mine` lines could list. */
const openRef = (plan: Plan): boolean =>
  (plan.rows ?? []).some(
    (row) => row.group !== "done" && (row.ref.includes("#") || row.ref.includes("/")),
  );

export function boardBacklog(env: BoardEnv, assets: AssetsView | undefined, ask: Ask): Rank {
  return (plans, now) => {
    const { mine } = ask;
    // Without ledger evidence or a forge cache, only the owner view can print a line.
    const owned =
      mine !== undefined &&
      ask.priorityEnabled &&
      plans.some((plan) => listed(plan, mine) && openRef(plan));
    if (!ask.evidence && !owned) return { lines: [], proposal: null };
    checkPriorityPolicy(env);
    const assetsPath = resolve(env.cwd, env.assetsPath);
    const vars = env.env ?? process.env;
    const rows = backlogRows(join(dirname(assetsPath), "ledger.jsonl"));
    const input = { cwd: env.cwd, assetsPath: env.assetsPath, env: vars };
    const records =
      plans.length === 0 ? [] : (openPlans(input, assets, ask.pdir, "backlog").plans ?? []);
    const { lines, proposal } = boardRanking({
      entries: rows.map(({ line, row }) => [line - 1, row] as const),
      ledgerSources: new Map(rows.map(({ line, source }) => [line - 1, source])),
      plans: new Map(
        records
          .filter((plan) => listed(plan, mine))
          .map((plan) => [plan.slug, [plan, {}] as const]),
      ),
      assetsText: assetsText(assetsPath),
      now: parseInstant(now)?.micros ?? deferNow("time needs Python"),
      options: { reconcile: false },
      flags: { mine: mine !== undefined, full: ask.full },
      locale: vars,
    });
    return { lines, proposal };
  };
}
