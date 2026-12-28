// The reviews lock `_record_review` takes (`orch_landing_base.reviews_lock`): the ledger's
// `.reviews.lock.sqlite` file through the production landing locks, `nodeLocks`, which retry
// with a short backoff and raise `LandingLockUnusable` for a file they cannot use. A command that
// passes one `ReviewsLockBudget` to every acquisition bounds its whole wait.
import { pythonRegex } from "../../parity/regex.ts";
import { nodeLocks, type LockWait } from "../landing/forge/node-locks.ts";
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

/** Python's `_LOCK_DB_TIMEOUT_SECONDS`, in milliseconds. */
const LOCK_TIMEOUT_MS = 30_000;
const POSITIVE_MS = pythonRegex(String.raw`^[1-9][0-9]{0,8}\Z`);

/** The command spent its whole lock-wait budget; the work under the lock never ran. Do not defer to
 * Python on it: that would join the same queue and hold the lock longer. */
export class ReviewsLockTimeoutError extends Error {
  readonly path: string;
  constructor(path: string, limitMs: number) {
    const name = path.endsWith(".gates.json.lock.sqlite") ? "gates" : "reviews";
    super(`${name} lock busy for >${limitMs / 1000}s (${path})`);
    this.path = path;
  }
}

/** One command's lock-wait budget, and the `ReviewsLock` that spends it. Waits add up over every
 * `lock` call, nested ones too; the time a lock is held never counts. */
export class ReviewsLockBudget implements ReviewsLock, LockWait {
  readonly limitMs: number;
  #spent = 0;
  #since: number | undefined;
  constructor(limitMs: number) {
    this.limitMs = limitMs;
  }
  #elapsed(): number {
    return this.#since === undefined
      ? this.#spent
      : this.#spent + (globalThis.performance.now() - this.#since);
  }
  /** Whole milliseconds waited so far: 0 when no lock was held elsewhere. */
  get lockWaitMs(): number {
    return Math.round(this.#elapsed());
  }
  waiting(path: string): number {
    this.#since ??= globalThis.performance.now();
    const left = this.limitMs - this.#elapsed();
    if (left <= 0) throw new ReviewsLockTimeoutError(path, this.limitMs);
    return left;
  }
  stop(): void {
    this.#spent = this.#elapsed();
    this.#since = undefined;
  }
  lock<T>(path: string, work: () => T): T {
    return nodeLocks({ sleep }, undefined, this).lock(path, work);
  }
}

/** A command's budget: 30 s, or `AO_REVIEWS_LOCK_TIMEOUT_MS` when it is a positive integer, and at
 * most `maxMs` (a caller's own remaining deadline). */
export function reviewsLockBudget(
  env: Readonly<Record<string, string | undefined>>,
  maxMs: number = Number.POSITIVE_INFINITY,
): ReviewsLockBudget {
  const set = env["AO_REVIEWS_LOCK_TIMEOUT_MS"] ?? "";
  return new ReviewsLockBudget(
    Math.min(POSITIVE_MS.test(set) ? Number(set) : LOCK_TIMEOUT_MS, maxMs),
  );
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
