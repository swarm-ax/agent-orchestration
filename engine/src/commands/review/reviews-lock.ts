// The reviews lock `_record_review` takes (`orch_landing_base.reviews_lock`): the ledger's
// `.reviews.lock.sqlite` file through the production landing locks, `nodeLocks`, which make one
// attempt every 50 ms without limit and raise `LandingLockUnusable` for a file they cannot use.
import { nodeLocks } from "../landing/forge/node-locks.ts";
import { reviewsLockPath, type Locks } from "../landing/forge/state-files.ts";

export type ReviewsLock = Pick<Locks, "lock">;

const pause = new Int32Array(new SharedArrayBuffer(4));
/** `time.sleep`: it blocks, as Python's waiting does. */
const sleep = (seconds: number) => void Atomics.wait(pause, 0, 0, seconds * 1000);

/** `work` under the reviews lock of the ledger at `real` (its realpath): `locks`, else `nodeLocks`. */
export function underReviewsLock<T>(
  real: string,
  locks: ReviewsLock | undefined,
  work: () => T,
): T {
  return (locks ?? nodeLocks({ sleep })).lock(reviewsLockPath(real), work);
}
