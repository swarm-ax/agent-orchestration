// F15.11, `orch_landing_once.confirm_reviewed_status`: a one-call landing the forge already observed
// holds unless a clean review covers that range, or settles when the forge reports it admitted.
import { HOLD, hold, type LandingStop } from "../stop.ts";
import type { Admission, AdmissionPorts, ReviewedStatus } from "./admission-ports.ts";
import { adapterAdmission, githubOneCallState } from "./admission-state.ts";
import { LandingInvariant, PyValueError } from "./errors.ts";
import { isDict, type PyJson } from "./py-json.ts";
import { pyEq, pyTruthy } from "./py-value.ts";

/** The review rows `confirm_reviewed_status` accepts: the qualifying round's review when a review
 * is required, else the ready rows. */
function reviewRows(input: ReviewedStatus): readonly PyJson[] {
  if (!pyTruthy(input.required)) return input.ready;
  if (!pyTruthy(input.qualifying)) return [];
  if (!isDict(input.qualifying))
    throw new LandingInvariant("a qualifying review that is not a dict");
  const review = input.qualifying.get("review");
  const empty: PyJson = new Map<string, PyJson>();
  return [review === undefined ? empty : review];
}

/** `confirm_reviewed_status(core, a, preflight, policy, approval)`: the hold for an observed
 * one-call landing. A status that settles throws `LandingSettled` through it. */
export function confirmReviewedStatus(
  ports: AdmissionPorts,
  a: Record<string, unknown>,
  admission: Admission,
  input: ReviewedStatus,
): LandingStop {
  const [base, head] = [(a["base"] ?? null) as PyJson, (a["head"] ?? null) as PyJson];
  const covered = reviewRows(input).some((row) => {
    if (!isDict(row)) throw new LandingInvariant("a review row that is not a dict");
    return pyEq(row.get("base") ?? null, base) && pyEq(row.get("head") ?? null, head);
  });
  if (!covered) {
    a["_landing_recovery"] = ports.reviewFix(a, input.repoDir, input.repo, input.ref, base, head);
    return hold("review-evidence", HOLD + "record a clean review for the observed range");
  }
  const raw = a["wait_checks"] === true ? (a["_wait_checks_deadline"] ?? null) : null;
  if (raw !== null && typeof raw !== "number")
    throw new LandingInvariant("a wait-checks deadline that is not a number");
  const options = { reviewed: input.current, deadline: raw ?? undefined };
  try {
    if (a["adapter"] === "github") githubOneCallState(ports, a, admission, options);
    else adapterAdmission(ports, a, admission, input.current, options);
  } catch (error) {
    if (error instanceof PyValueError) return hold("receipt-or-forge", HOLD + error.message);
    throw error;
  }
  return hold("receipt-or-forge", HOLD + "forge status changed while checking the reviewed range");
}
