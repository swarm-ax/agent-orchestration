import { localStamp } from "../commands/ledger/clock.ts";
import { text, type Flags } from "./argv.ts";
import { REPORT_CONTRACT } from "./rank.ts";
import { receiptScores } from "./receipt-scores.ts";
import { boundAction, receiptFields } from "./record-rows.ts";
import { rankReviewer } from "./reviewer-rank.ts";
import { rankTracked } from "./tracked-rank.ts";
import { action, deferNow, type RoutingEnv, type RoutingResult } from "./types.ts";
import { unboundInputs, type Offers } from "./unbound-inputs.ts";
import { unboundGate, writeUnbound } from "./unbound-write.ts";

export function selectUnbound(flags: Flags, offers: Offers, env: RoutingEnv): RoutingResult {
  const { call, host, harness, repo } = unboundInputs(flags, offers, env);
  const pick = call.implementer ? rankReviewer(call, host) : rankTracked(call, host, harness);
  if (pick.followup !== undefined) deferNow("unbound follow-up");
  const stamp = {
    now: env.clock?.stamp ?? localStamp(new Date(host.now.ms)),
    repo,
  };
  const { scores, mask } = receiptScores(pick.scoreBreakdown, pick.quotaReasonMask);
  const row = receiptFields(
    call,
    {
      poolId: pick.poolId,
      rung: pick.rung,
      serviceTier: pick.serviceTier,
      candidates: pick.candidates,
      provisional: pick.provisional,
      action: pick.action,
      scoreBreakdown: scores,
      quotaReasonMask: mask,
    },
    stamp,
    { run: call.runId, rubric: null },
  );

  const contract = text(flags, "--role") === "reviewer" ? REPORT_CONTRACT : [];
  const result = [...contract, ...pick.notes, action(boundAction(pick.action, call.runId))];
  return writeUnbound(
    host,
    env,
    row,
    call.runId,
    result,
    unboundGate(flags, host, env, repo, stamp.now),
  );
}
