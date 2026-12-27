// F15.12-F15.16, `_execute_one_call`'s `attempt_once` under the target's landing lock: GitHub's
// state, the live read and its checks, the executable adapter's status, the ledger recheck, the
// effect guard and the attempt marker, then `mutate`. The identity observer
// (`observe_landing_execution`) belongs to the retired identity layer and is not ported.
import { Defer } from "../../review/report-text.ts";
import type { LandingStop } from "../stop.ts";
import { adapterAdmission, githubOneCallState, issueValue } from "./admission-state.ts";
import { LandingRetry } from "./errors.ts";
import { verifyLiveRange } from "./live-range.ts";
import { mutate } from "./once-mutate.ts";
import { checkDeadline, DRIFT, earlierAttempt, settled } from "./once-run.ts";
import type { OneCallRun } from "./once-run.ts";
import { isDict, type PyJson, type PyObject } from "./py-json.ts";
import { sameItem } from "./py-value.ts";
import { adapterRequiredChecks, checkAdapterPending } from "./required-checks.ts";

/** The live range, read and checked against the preflight's. */
function liveRange(run: OneCallRun): PyObject {
  const { ports, a, current } = run;
  const options = { attestation: run.status ? null : run.attestation, deadline: run.deadline };
  let live = ports.forge(a, "read", null, { ...options });
  if (a["adapter"] === "github") {
    // The forge call returns a validated dict.
    if (!isDict(live)) throw new Defer("a live range that is not a dict");
    live = new Map(live).set("linked_issues", [...(a["_linked_issues"] as PyJson[])]);
  }
  return verifyLiveRange(ports.git, run.repoDir, current, live, {
    reviewedBase: (a["base"] ?? null) as PyJson,
    useQueue: run.useQueue,
    mergedResultCheck: run.mergedCheck,
    adapter: (a["adapter"] ?? null) as PyJson,
    item: run.item,
    expectedPolicyBlob: run.expectedBlob,
    retry: LandingRetry,
    driftMessage: DRIFT,
    deadline: run.deadline ?? null,
  });
}

/** `attempt_once(active_regime)`: the range it queued or merged, or the ledger recheck's hold. */
export function attemptOnce(run: OneCallRun, regime: string): PyObject | LandingStop {
  const { ports, a, current } = run;
  checkDeadline(run);
  a["_confirmed_retry_removed"] = null;
  const options = { reviewed: current, deadline: run.deadline };
  if (a["adapter"] === "github") {
    const state = settled(run, () => githubOneCallState({ ...ports }, a, run.admission, options));
    const [head, branch, issues] = state;
    const range = [run.head, current.get("base_ref") ?? null, a["_linked_issues"] as PyJson];
    if (!sameItem([head, branch, issueValue(issues)], range)) throw new LandingRetry(DRIFT);
  }
  const live = liveRange(run);
  if (a["adapter"] !== "github")
    settled(run, () => adapterAdmission({ ...ports }, a, run.admission, live, options));
  const stop = ports.recheck(a, run.ledger, run.deadline);
  if (stop !== null) return stop;
  ports.validateEffect(live);
  const retryRemoved = (a["retry_removed"] ?? null) as PyJson;
  // Past an effect the checks below decide either way after the clear, as Python clears first.
  const beforeClear = () => run.useQueue && !run.stage.effected && adapterRequiredChecks(live);
  earlierAttempt(run, retryRemoved, beforeClear);
  const pending = run.useQueue ? checkAdapterPending(live, regime, run.stage.effected) : [];
  if (pending.length > 0) run.lastPending.splice(0, run.lastPending.length, ...pending);
  checkDeadline(run);
  return mutate(run, live, { pending, regime, retryRemoved });
}
