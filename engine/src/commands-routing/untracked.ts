import { preference } from "../core/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { buildLadder, type Ladder } from "./ladder.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { REPORT_CONTRACT, type Selection } from "./rank.ts";
import {
  bands,
  paceAdvice,
  rankReviewer,
  implementerOffers,
  orderOffers,
  spareAdvisory,
  type RankCall,
} from "./reviewer-rank.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import { rankTracked } from "./tracked-rank.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

/** On this host there are no low pools to omit or exhausted pools to wait for. */
function requireFailOnLowInert(host: SelectHost): void {
  const pools = host.assets.get("providers") ?? [];
  if (
    host.rows.length !== 0 ||
    [...host.assets.keys()].some((key) => !["version", "providers", "updated"].includes(key)) ||
    !Array.isArray(pools) ||
    pools.some(
      (pool) =>
        !(pool instanceof Map) ||
        pool.get("status") !== "ok" ||
        [...pool.keys()].some((key) => key !== "id" && key !== "status"),
    )
  )
    deferNow("flag needs argparse");
}

function untracked(
  env: RoutingEnv,
  harness: string,
  failOnLow: boolean,
  run: (host: SelectHost) => RoutingResult,
): RoutingResult {
  if (env.repoRoot === "") deferNow("checkout root");
  try {
    const host = loadSelectHost(env, "", undefined, { untracked: { harness } });
    if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
    if (failOnLow) requireFailOnLowInert(host);
    const result = run(host);
    if (!host.journal.verify()) deferNow("the host changed meanwhile");
    return result;
  } catch (error) {
    if (error instanceof models.Defer) return deferNow(error.message);
    if (error instanceof Error && "code" in error) return deferNow("state Python cannot read");
    throw error;
  }
}

export function selectRanked(
  given: Selection,
  env: RoutingEnv,
  harness: string,
  failOnLow = false,
): RoutingResult {
  return untracked(env, harness, failOnLow, (host) => {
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

export function selectLadder(
  given: Ladder,
  env: RoutingEnv,
  harness: string,
  failOnLow = false,
): RoutingResult {
  return untracked(env, harness, failOnLow, (host) => {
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
      bands(rows, assets);
      return rows[0];
    };
    const original = [...scan.rows];
    const pick = order(scan.rows);
    const advice = spareAdvisory(
      scan,
      given.current === undefined ? paceAdvice(original, pick, order) : [],
    );
    const { lines, act } = buildLadder(
      given.coordination,
      floor,
      { ...scan, advice },
      env,
      given.ignored,
      undefined,
      { host, harness, current: given.current },
    );
    return handled(0, [...lines, ...ledgerLines(host), action(act)]);
  });
}
