import { preference } from "../core/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { buildLadder, type Ladder } from "./ladder.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { bands, paceAdvice } from "./pace-order.ts";
import { before, REPORT_CONTRACT, type Selection } from "./rank.ts";
import {
  rankReviewer,
  implementerOffers,
  orderOffers,
  spareAdvisory,
  type RankCall,
} from "./reviewer-rank.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import { rankTracked } from "./tracked-rank.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

function untracked(env: RoutingEnv, run: (host: SelectHost) => RoutingResult): RoutingResult {
  if (env.repoRoot === "") deferNow("checkout root");
  try {
    const host = loadSelectHost(env, "", undefined, { untracked: true });
    if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
    const result = run(host);
    if (!host.journal.verify()) deferNow("the host changed meanwhile");
    return result;
  } catch (error) {
    if (error instanceof models.Defer) return deferNow(error.message);
    if (error instanceof Error && "code" in error) return deferNow("state Python cannot read");
    throw error;
  }
}

export function selectRanked(given: Selection, env: RoutingEnv, harness: string): RoutingResult {
  return untracked(env, (host) => {
    const call: RankCall = { ...given, available: given.pairs, untracked: true };
    if (given.role === "reviewer") {
      const pick = rankReviewer(call, host);
      if (pick.stage !== 1) deferNow("no reviewer meets the tier");
      return handled(0, [
        ...(given.explicit ? REPORT_CONTRACT : []),
        ...pick.notes,
        ...ledgerLines(host),
        action(pick.action),
      ]);
    }
    const pick = rankTracked(call, host, harness);
    return handled(0, [...pick.notes, ...ledgerLines(host), action(pick.action)]);
  });
}

export function selectLadder(given: Ladder, env: RoutingEnv): RoutingResult {
  return untracked(env, (host) => {
    if (preference(host.assets, "orchestrator") !== undefined) deferNow("orchestrator preferences");
    // Python suppresses the ignored-flags note for any conditional approval, even
    // when its target is absent from the offers. requireDefaults checks approved_fast.
    const emergency = preference(host.assets, "approved_emergency");
    if (
      Array.isArray(emergency) &&
      emergency.some((entry) => entry instanceof Map && entry.has("when"))
    )
      deferNow("a pending grant");
    const { scan, floor, assets } = implementerOffers(
      {
        available: given.pairs,
        implementer: "",
        complexity: "",
        risk: given.risk,
        untracked: true,
        coordination: given.coordination,
      },
      host,
    );
    if (scan.granted.size) deferNow("a pending grant");
    const order = (rows: typeof scan.rows) => {
      orderOffers(host.catalog, rows);
      bands(rows, assets, before);
      return rows[0];
    };
    const original = [...scan.rows];
    const advice = spareAdvisory(scan, paceAdvice(original, order(scan.rows), order));
    const { lines, act } = buildLadder(
      given.coordination,
      floor,
      { ...scan, advice },
      env,
      given.ignored,
    );
    return handled(0, [...lines, ...ledgerLines(host), action(act)]);
  });
}
