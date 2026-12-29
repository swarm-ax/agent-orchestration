import { mkdirSync } from "node:fs";
import { dirname, relative } from "node:path";

import { reviewsLockPath } from "../landing/forge/state-files.ts";
import { toplevel, type Where } from "../ledger/log-repo.ts";
import { LEDGER_LOCK } from "../ledger/store.ts";
import { deferOnUnsafeLock } from "../shared/lock-db.ts";
import { underReviewsLock, type ReviewsLock } from "./reviews-lock.ts";

/** A receipt inside the checkout would change the diff Python takes after writing it. */
export function newLabelDefer(real: string, where: Where): string | undefined {
  const top = toplevel(where);
  return top === undefined || !relative(top, real).startsWith("../")
    ? "scope ledger inside checkout"
    : undefined;
}

/** Check both lock databases before creating directories or opening either lock. */
export function checkLocks(real: string): void {
  deferOnUnsafeLock(reviewsLockPath(real));
  deferOnUnsafeLock(real + LEDGER_LOCK);
}

/** Only after the read-only checks: create the ledger directory and lock it for the second read. */
export function withScopeLock<T>(real: string, locks: ReviewsLock | undefined, work: () => T): T {
  mkdirSync(dirname(real), { recursive: true });
  return underReviewsLock(real, locks, work);
}
