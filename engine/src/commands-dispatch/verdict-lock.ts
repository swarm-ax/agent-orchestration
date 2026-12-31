import { existsSync } from "node:fs";

import { gatesLockPath, reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { LEDGER_LOCK } from "../commands/ledger/store.ts";
import type { ReviewsLockBudget } from "../commands/review/reviews-lock.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { deferNow, type DispatchEnv } from "./result.ts";
import { sameIdentity } from "./verdict-subject.ts";
import type { ReadyAttempt } from "./verdict-write.ts";

export {
  metered,
  reviewsLockBudget,
  ReviewsLockTimeoutError,
} from "../commands/review/reviews-lock.ts";
export { withDispatchLocks } from "./verdict-retro.ts";

export type WriteEnv = DispatchEnv & { lockBudget: ReviewsLockBudget };
const SERIAL_WAIT_MS = 5000;

/** An optimistic final claim can restart after any of these locks has been taken. */
export function requireClaimLocks(real: string, writesGate: boolean): void {
  const locks = [reviewsLockPath(real), real + LEDGER_LOCK];
  if (writesGate) locks.push(gatesLockPath(`${real}.gates.json`));
  if (!locks.every(existsSync)) deferNow("final claim needs its permanent locks");
}

export function sameTarget(first: ReadyAttempt, next: ReadyAttempt): boolean {
  return (
    first.accepted.view.real === next.accepted.view.real &&
    first.plan.role === next.plan.role &&
    sameIdentity(first.plan.subject, next.plan.subject)
  );
}

export function tailChanged(): never {
  return deferNow("the ledger changed meanwhile");
}

export function requireFastLock(budget: ReviewsLockBudget): void {
  if (budget.lockWaitMs >= SERIAL_WAIT_MS) tailChanged();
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
