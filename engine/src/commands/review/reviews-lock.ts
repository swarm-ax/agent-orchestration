// The reviews lock `_record_review` takes (`orch_landing_base.reviews_lock`): the ledger's
// `.reviews.lock.sqlite` file through the production landing locks, `nodeLocks`, which make one
// attempt every 50 ms without limit and raise `LandingLockUnusable` for a file they cannot use.
import { nodeLocks } from "../landing/forge/node-locks.ts";
import { reviewsLockPath, type Locks } from "../landing/forge/state-files.ts";

export type ReviewsLock = Pick<Locks, "lock">;

/** One routed call's waiting and tries, for its `engine-calls` row (#618); one per call. */
export class LockMeter {
  waitMs = 0;
  attempts = 0;
}

const pause = new Int32Array(new SharedArrayBuffer(4));
/** `time.sleep`: it blocks, as Python's waiting does. */
const sleep = (seconds: number) => void Atomics.wait(pause, 0, 0, seconds * 1000);

/**
 * `work` under the reviews lock of the ledger at `real` (its realpath): `locks`, else `nodeLocks`.
 * `meter` gets the time until the lock is taken, or given up on.
 */
export function underReviewsLock<T>(
  real: string,
  locks: ReviewsLock | undefined,
  work: () => T,
  meter?: LockMeter,
): T {
  const start = globalThis.performance.now();
  let pending = true;
  // Once: when the lock is taken, else when the attempt to take it throws.
  const waited = () => {
    if (pending && meter !== undefined) meter.waitMs += globalThis.performance.now() - start;
    pending = false;
  };
  try {
    return (locks ?? nodeLocks({ sleep })).lock(reviewsLockPath(real), () => {
      waited();
      return work();
    });
  } finally {
    waited();
  }
}

/** The bounded lock gave up: another process held the reviews lock for the whole wait. */
export class ReviewsLockBusy extends Error {}

/** `nodeLocks` that waits at most `seconds` in all, then throws `ReviewsLockBusy` (l2-r1 F4). */
export function boundedLock(seconds: number): ReviewsLock {
  let waited = 0;
  return nodeLocks({
    sleep: (step) => {
      waited += step;
      if (waited > seconds) throw new ReviewsLockBusy("the reviews lock stayed busy");
      sleep(step);
    },
  });
}
