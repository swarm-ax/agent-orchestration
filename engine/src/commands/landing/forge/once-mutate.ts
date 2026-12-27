// F15.17-F15.20, the end of `attempt_once`: the pending marker, the forge's queue or merge with
// GitHub's base check and last recheck, an unknown queue outcome's status check, then the admitted
// marker and the admission file.
import { Defer } from "../../review/report-text.ts";
import type { LandingStop } from "../stop.ts";
import { adapterAdmission, githubOneCallState } from "./admission-state.ts";
import { saveAdmission } from "./admission.ts";
import { isBaseInvariant } from "./base-invariant.ts";
import { LandingRetry, PyValueError, QueueOutcomeUnknown } from "./errors.ts";
import { clearAttemptMarker } from "./markers.ts";
import { checkDeadline, markAdmitted, RecheckHold, settled, writeMarker } from "./once-run.ts";
import type { OneCallRun } from "./once-run.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { pyTruthy } from "./py-value.ts";

/** `verify_github_base(live_base, live_blob)`: the queue may land on a base that moved only as the
 * reviewed range allows. */
function verifyBase(run: OneCallRun, base: PyJson, blob: PyJson): void {
  checkDeadline(run);
  const { a, current } = run;
  const check = {
    repoDir: run.repoDir,
    oldTip: current.get("base") ?? null,
    newTip: base,
    head: run.head,
    reviewedBase: (a["base"] ?? null) as PyJson,
    expectedPolicyBlob: run.expectedBlob,
    livePolicyBlob: blob,
    item: run.item,
    adapter: (a["adapter"] ?? null) as PyJson,
  };
  const [ok, reason] = isBaseInvariant(
    run.ports.git,
    { ...check },
    { deadline: run.deadline ?? null },
  );
  if (!ok) throw new LandingRetry(`${reason} before execution`);
}

/** The `QueueOutcomeUnknown` an unknown outcome raises, after the status check when time is left. */
function unknownOutcome(run: OneCallRun, error: QueueOutcomeUnknown): QueueOutcomeUnknown {
  const { ports, a, current } = run;
  let detail = error.message;
  if (!detail.includes("queue outcome unknown")) detail += "; queue outcome unknown";
  if (run.deadline === undefined || ports.clock.monotonic() < run.deadline) {
    const options = { reviewed: current, deadline: run.deadline };
    try {
      settled(run, () =>
        a["adapter"] === "github"
          ? githubOneCallState({ ...ports }, a, run.admission, options)
          : adapterAdmission({ ...ports }, a, run.admission, current, options),
      );
    } catch (status) {
      // Past the pending marker Python's status check decides what it adds (G3): the outcome
      // stays unknown on the forge's detail.
      if (status instanceof Defer) ports.declared?.(status.message);
      else if (!(status instanceof PyValueError)) throw status;
      else if (pyTruthy(a["_landing_recovery"] as PyJson))
        detail += `; status check: ${status.message}`;
    }
  }
  return new QueueOutcomeUnknown(detail);
}

/** The queue or merge of `live`: the range it recorded, or the hold GitHub's last recheck ended
 * with. */
export function mutate(
  run: OneCallRun,
  live: PyObject,
  { pending, regime, retryRemoved }: { pending: string[]; regime: string; retryRemoved: PyJson },
): PyObject | LandingStop {
  const { ports, a } = run;
  const github = a["adapter"] === "github";
  const beforeMutate = () => {
    const stop = ports.recheck(a, run.ledger, run.deadline);
    if (stop !== null) throw new RecheckHold(stop);
    checkDeadline(run);
    writeMarker(run, "pending", retryRemoved);
  };
  if (!github) writeMarker(run, "pending", retryRemoved);
  const advance = run.useQueue && !pyTruthy(run.mergedCheck) && github;
  try {
    ports.forge(a, run.operation, live, {
      attestation: run.attestation,
      recoverQueue: true,
      verifyBase: advance ? (base, blob) => verifyBase(run, base, blob) : undefined,
      mergeQueueChecks: run.useQueue ? regime : null,
      pendingChecks: pending,
      deadline: run.deadline,
      beforeMutate: github ? beforeMutate : undefined,
    });
  } catch (error) {
    if (error instanceof RecheckHold) return error.stop;
    if (!(error instanceof PyValueError)) throw error;
    if (error instanceof QueueOutcomeUnknown) throw unknownOutcome(run, error);
    clearAttemptMarker(ports.files, run.markerPath);
    throw error;
  }
  markAdmitted(run);
  saveAdmission({ ...ports }, run.admission, run.current);
  return live;
}
