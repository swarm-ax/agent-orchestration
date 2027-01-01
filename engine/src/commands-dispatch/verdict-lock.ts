import { existsSync } from "node:fs";

import { gatesLockPath, reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { AppendFailed, LEDGER_LOCK } from "../commands/ledger/store.ts";
import type { ReviewsLockBudget } from "../commands/review/reviews-lock.ts";
import { holdLockDb, retroLockPath } from "../commands/shared/lock-db.ts";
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

/** An optimistic final claim, or a partial replay, can still defer after any of these locks has
 * been taken: taking one that does not exist yet would leave a file behind. */
export function requireClaimLocks(real: string, writesGate: boolean, retro = false): void {
  const locks = [reviewsLockPath(real), real + LEDGER_LOCK];
  if (writesGate) locks.push(gatesLockPath(`${real}.gates.json`));
  if (retro) locks.push(retroLockPath(real));
  if (!locks.every(existsSync)) deferNow("final claim needs its permanent locks");
}

/** The writers' lock Python's deduplicated append takes even when its row is already there. */
export function underWriteLock<T>(real: string, work: () => T): T {
  let held: ReturnType<typeof holdLockDb>;
  try {
    held = holdLockDb(real + LEDGER_LOCK);
  } catch {
    throw new AppendFailed("the ledger lock is unusable or busy");
  }
  try {
    return work();
  } finally {
    held.release();
  }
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
