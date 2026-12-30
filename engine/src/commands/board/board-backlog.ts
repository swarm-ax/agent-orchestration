// `board_ranking` for `board_cmd`: recurring and quiet lines and the filing proposal.
import { dirname, join, resolve } from "node:path";

import { assetsText, backlogRows, optional } from "../../backlog/host-files.ts";
import { openPlans } from "../../host/plans.ts";
import type { AssetsView } from "../../host/types.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { boardRanking } from "./board-ranking.ts";
import type { Rank } from "./board-view.ts";
import { checkPriorityPolicy, quietRows } from "./extras-ledger.ts";
import { forgeCachePath, planStamps, stampOf, type BoardEnv } from "./sandbox.ts";

type Ask = {
  pdir: string;
  /** The ledger holds a row the ranking counts. */
  evidence: boolean;
  /** `stampOf` the assets file, from before anything read it. */
  assetsSeen: string;
  full: boolean;
  mine?: boolean;
  repo?: string | undefined;
  reconcilePreference?: boolean | undefined;
  retry?: NonNullable<Parameters<typeof boardRanking>[0]["flags"]>["retry"];
};

/** Call before the board reads its plans: the ranking reads them again. */
export function boardBacklog(env: BoardEnv, assets: AssetsView | undefined, ask: Ask): Rank {
  const mine = ask.mine === true;
  const reconciling = ask.reconcilePreference === true;
  const cachePath = forgeCachePath(env.cwd, env.assetsPath);
  const cacheSeen = stampOf(cachePath);
  const seen = reconciling || ask.evidence || mine || cacheSeen !== "" ? planStamps(ask.pdir) : "";
  return (plans, now, preview) => {
    if (stampOf(cachePath) !== cacheSeen) deferNow("forge cache changed while the board was read");
    if (!reconciling && cacheSeen === "" && !ask.evidence && !(mine && plans.length > 0))
      return { lines: [], proposal: null };
    const assetsPath = resolve(env.cwd, env.assetsPath);
    const vars = env.env ?? process.env;
    const at = parseInstant(now)?.micros ?? deferNow("time needs Python");
    const rows = backlogRows(join(dirname(assetsPath), "ledger.jsonl"));
    // A model event appended since the first ledger read is among these rows.
    quietRows(
      rows.map(({ row }) => row),
      at / 1e6,
      reconciling,
    );
    const input = { cwd: env.cwd, assetsPath: env.assetsPath, env: vars };
    const wanted = new Set(plans.map((plan) => plan.slug));
    const records =
      plans.length === 0
        ? []
        : (openPlans(input, assets, ask.pdir, "backlog").plans ?? []).filter((plan) =>
            wanted.has(plan.slug),
          );
    const { lines, proposal } = boardRanking({
      entries: rows.map(({ line, row }) => [line - 1, row] as const),
      ledgerSources: new Map(rows.map(({ line, source }) => [line - 1, source])),
      plans: new Map(
        records
          .filter((plan) => plan.span && !plan.closed)
          .map((plan) => [plan.slug, [plan, {}] as const]),
      ),
      assetsText: assetsText(assetsPath),
      forgeCache: preview ?? optional(cachePath) ?? new Uint8Array(),
      now: at,
      options: { reconcile: false },
      flags: {
        full: ask.full,
        mine,
        retry: ask.retry,
        ...(ask.repo === undefined ? {} : { repo: ask.repo }),
      },
      locale: vars,
    });
    // What the answer depends on, as it is after the reads above.
    if (planStamps(ask.pdir) !== seen) deferNow("a plan changed while the board was read");
    if (stampOf(assetsPath) !== ask.assetsSeen) deferNow("assets changed while the board was read");
    if (stampOf(cachePath) !== cacheSeen) deferNow("forge cache changed while the board was read");
    checkPriorityPolicy(env);
    return { lines, proposal };
  };
}
