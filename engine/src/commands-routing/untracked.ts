import * as models from "../reviewer-selection/entry.ts";
import { rankLadder, type Ladder } from "./ladder-rank.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { untrackedQuotaHold } from "./quota-hold.ts";
import { REPORT_CONTRACT, type Selection } from "./rank.ts";
import { rankReviewer, type RankCall } from "./reviewer-rank.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import { saveArchiveCache } from "./select-ledger.ts";
import { rankTracked } from "./tracked-rank.ts";
import { action, deferNow, finish, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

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
    saveArchiveCache(host.pending, env.env);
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
    const asked = { ...given, available: given.pairs };
    const onEmpty: RankCall["onEmpty"] = (offers) => {
      const hold = untrackedQuotaHold(offers, asked, host, env);
      if (hold !== undefined) finish(hold);
    };
    const call: RankCall = { ...asked, untracked: true, onEmpty };
    if (given.role === "reviewer") {
      const pick = rankReviewer(call, host);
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
    const { lines, act } = rankLadder(given, env, harness, host);
    return handled(0, [...lines, ...ledgerLines(host), action(act)]);
  });
}

export { selectOrchestratorRef, SELF_REF } from "./select-orchestrator.ts";
