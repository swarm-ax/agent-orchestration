// `board_ranking` for `board_cmd`: recurring and quiet lines and the filing proposal.
import { dirname, join, resolve } from "node:path";

import { assetsText, forgeCacheBytes, type Saves } from "../../backlog/host-files.ts";
import { openPlans } from "../../host/plans.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow, type SelectionResult } from "../selection/types.ts";
import { rankingDone } from "./board-plans.ts";
import { boardRanking } from "./board-ranking.ts";
import type { Rank } from "./board-view.ts";
import { checkPriorityPolicy, quietRows, rankingRows } from "./extras-ledger.ts";
import { forgeCachePath, planStamps, stampOf, type BoardEnv, type BoardRun } from "./sandbox.ts";

type Ask = {
  pdir: string;
  /** The ledger holds a row the ranking counts. */
  evidence: boolean;
  /** `stampOf` the assets file, from before anything read it. */
  assetsSeen: string;
  full: boolean;
  mine?: boolean;
  repo?: string | undefined;
  reconciling?: boolean;
  retry?: NonNullable<Parameters<typeof boardRanking>[0]["flags"]>["retry"];
  /** Takes the ledger read's cache writes, for the board to run once it has answered. */
  saves: Saves;
};

/** Runs a board and saves the ledger caches it read only when it answered: a defer writes nothing. */
export function savingBacklog(
  env: BoardEnv,
  run: (env: BoardRun) => SelectionResult,
): SelectionResult {
  const saves: Saves = [];
  const result = run({ ...env, saves });
  if (result.kind === "handled") for (const save of saves) save();
  return result;
}

/** Call before the board reads its plans: the ranking reads them again. */
export function boardBacklog(
  env: BoardEnv,
  assets: Parameters<typeof openPlans>[1],
  ask: Ask,
): Rank {
  const mine = ask.mine === true;
  const reconciling = ask.reconciling === true;
  const cachePath = forgeCachePath(env.cwd, env.assetsPath);
  const cacheSeen = stampOf(cachePath);
  const seen = reconciling || ask.evidence || mine || cacheSeen !== "" ? planStamps(ask.pdir) : "";
  return (plans, now, preview, lagIdsByPlan, ledger) => {
    if (preview === undefined && stampOf(cachePath) !== cacheSeen)
      deferNow("forge cache changed while the board was read");
    if (!reconciling && cacheSeen === "" && !ask.evidence && !(mine && plans.length > 0))
      return { lines: [], proposal: null };
    const assetsPath = resolve(env.cwd, env.assetsPath);
    const vars = env.env ?? process.env;
    const at = parseInstant(now)?.micros ?? deferNow("time needs Python");
    const rows = ledger ?? rankingRows(join(dirname(assetsPath), "ledger.jsonl"), vars, ask.saves);
    // A model event appended since the first ledger read is among these rows.
    quietRows(
      rows.map(({ row }) => row),
      at / 1e6,
    );
    const records = loadBacklogRecords(
      { cwd: env.cwd, assetsPath: env.assetsPath, env: vars },
      assets,
      ask.pdir,
      plans,
      lagIdsByPlan,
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
      forgeCache: preview ?? forgeCacheBytes(cachePath) ?? new Uint8Array(),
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
    if (preview === undefined && stampOf(cachePath) !== cacheSeen)
      deferNow("forge cache changed while the board was read");
    checkPriorityPolicy(env);
    return { lines, proposal };
  };
}

function loadBacklogRecords(
  input: { cwd: string; assetsPath: string; env: NodeJS.ProcessEnv },
  assets: Parameters<typeof openPlans>[1],
  pdir: string,
  plans: Parameters<Rank>[0],
  lagIdsByPlan: Parameters<Rank>[3],
) {
  const wanted = new Set(plans.map((plan) => plan.slug));
  const records =
    plans.length === 0
      ? []
      : (openPlans(input, assets, pdir, "backlog").plans ?? []).filter((plan) =>
          wanted.has(plan.slug),
        );
  applyReconciledGroups(records, lagIdsByPlan);
  return records;
}

function applyReconciledGroups(
  records: Parameters<Rank>[0],
  lagIdsByPlan: Parameters<Rank>[3],
): void {
  // Only these private backlog records are re-read without the board's effective groups.
  for (const plan of records) {
    const lagging = lagIdsByPlan?.get(plan.slug);
    if (lagging !== undefined)
      for (const row of plan.rows ?? []) if (rankingDone(row, lagging)) row.group = "done";
  }
}
