import { reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import {
  ReviewsLockTimeoutError,
  type ReviewsLockBudget,
} from "../commands/review/reviews-lock.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { DispatchEnv } from "./result.ts";
import { sameIdentity } from "./verdict-subject.ts";
import type { ReadyAttempt } from "./verdict-write.ts";

export { metered, reviewsLockBudget, ReviewsLockTimeoutError } from "../commands/review/reviews-lock.ts";
export { withDispatchLocks } from "./verdict-retro.ts";

export type WriteEnv = DispatchEnv & { lockBudget: ReviewsLockBudget };
const SERIAL_WAIT_MS = 5000;

export function sameTarget(first: ReadyAttempt, next: ReadyAttempt): boolean {
  return (
    first.accepted.view.real === next.accepted.view.real &&
    first.plan.role === next.plan.role &&
    sameIdentity(first.plan.subject, next.plan.subject)
  );
}

export function requireFastLock(real: string, budget: ReviewsLockBudget): void {
  if (budget.lockWaitMs >= budget.limitMs)
    throw new ReviewsLockTimeoutError(reviewsLockPath(real), budget.limitMs);
  if (budget.lockWaitMs >= SERIAL_WAIT_MS) throw new Error("tail changed");
}

// A failed host check, malformed tail or cross-item dependency can invalidate the
// journal too. Count only an actual invalidating row for this pull request.
export function trackConflict(
  first: ReadyAttempt,
  cur: ReadyAttempt,
  conflict: () => void,
): ReadyAttempt {
  const { repo, ref, identity } = cur.plan.subject;
  if (identity.kind !== "pr" || !sameTarget(first, cur)) return cur;
  return {
    ...cur,
    invalidates: (row) => {
      if (!cur.invalidates(row)) return false;
      if (
        row.repo === repo &&
        (row.ref === ref || row.ref === cleanRef(ref)) &&
        (row.ref_identity === undefined || sameIdentity(row.ref_identity, identity))
      )
        conflict();
      return true;
    },
  };
}
