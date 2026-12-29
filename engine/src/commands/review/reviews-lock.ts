// The reviews lock `_record_review` takes (`orch_landing_base.reviews_lock`): the ledger's
// `.reviews.lock.sqlite` file through the production landing locks, `nodeLocks`, which retry
// with a short backoff and raise `LandingLockUnusable` for a file they cannot use. A command that
// passes one `ReviewsLockBudget` to every acquisition bounds its whole wait.
import { basename } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { nodeLocks, type LockWait } from "../landing/forge/node-locks.ts";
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
 * `meter`, for a caller without a budget, gets the time until the lock is taken, or given up on.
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

/** Python's `_LOCK_DB_TIMEOUT_SECONDS`, in milliseconds. */
const LOCK_TIMEOUT_MS = 30_000;
const POSITIVE_MS = pythonRegex(String.raw`^[1-9][0-9]{0,8}\Z`);

/** The command spent its whole lock-wait budget; the work under the lock never ran. Do not defer to
 * Python on it: that would join the same queue and hold the lock longer. */
export class ReviewsLockTimeoutError extends Error {
  readonly path: string;
  readonly lockName: string;
  readonly limitMs: number;
  readonly deadlineExpired: boolean;
  constructor(path: string, limitMs: number, deadlineExpired = false) {
    const file = basename(path);
    const name = file.endsWith(".write.lock.sqlite")
      ? "ledger"
      : file.endsWith(".gates.json.lock.sqlite") ||
          (file.startsWith("gates.") && file.length === "gates..lock.sqlite".length + 64)
        ? "gates"
        : file.endsWith(".retro.lock.sqlite")
          ? "retro"
          : "reviews";
    super(`${name} lock busy for >${limitMs / 1000}s (${path})`);
    this.path = path;
    this.lockName = name;
    this.limitMs = limitMs;
    this.deadlineExpired = deadlineExpired;
  }
}

type Acquisition = {
  before?: () => (() => void) | undefined;
  remainingMs?: () => number;
};

/** One command's lock-wait budget, and the `ReviewsLock` that spends it. Waits add up over every
 * `lock` call, nested ones too; the time a lock is held never counts. */
export class ReviewsLockBudget implements ReviewsLock, LockWait {
  readonly limitMs: number;
  #spent = 0;
  #attempts = 0;
  #since: number | undefined;
  #acquisition: Acquisition;
  constructor(limitMs: number, acquisition: Acquisition = {}) {
    this.limitMs = limitMs;
    this.#acquisition = acquisition;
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
  /** Lock acquisitions attempted through this budget. */
  get lockAttempts(): number {
    return this.#attempts;
  }
  waiting(path: string): number {
    const now = globalThis.performance.now();
    this.#since ??= now;
    const remaining = this.#acquisition.remainingMs?.() ?? Number.POSITIVE_INFINITY;
    const left = this.#since + (this.limitMs - this.#spent) - now;
    if (remaining <= 0) throw new ReviewsLockTimeoutError(path, this.limitMs, true);
    if (left <= 0) throw new ReviewsLockTimeoutError(path, this.limitMs);
    return this.#acquisition.remainingMs === undefined
      ? Math.ceil(left)
      : Math.min(left, remaining);
  }
  stop(): void {
    this.#spent = this.#elapsed();
    this.#since = undefined;
  }
  lock<T>(path: string, work: () => T): T {
    this.#attempts += 1;
    return nodeLocks({ sleep }, this.#acquisition.before?.(), this).lock(path, work);
  }
}

function configuredLockTimeout(
  env: Readonly<Record<string, string | undefined>>,
  fallback: number,
) {
  const set = env["AO_REVIEWS_LOCK_TIMEOUT_MS"] ?? "";
  return POSITIVE_MS.test(set) ? Number(set) : fallback;
}

/** Python scope allows 60 s for each reviews lock and 30 s for a ledger write lock. */
export function scopeLocks(env: Readonly<Record<string, string | undefined>>): ReviewsLock {
  const reviews = configuredLockTimeout(env, 60_000);
  const writer = configuredLockTimeout(env, LOCK_TIMEOUT_MS);
  return {
    lock(path, work) {
      const limit = path.endsWith(".write.lock.sqlite") ? writer : reviews;
      return new ReviewsLockBudget(limit).lock(path, work);
    },
  };
}

/** A command's budget: 30 s, or `AO_REVIEWS_LOCK_TIMEOUT_MS` when it is a positive integer, and at
 * most `maxMs` (a caller's own remaining deadline). */
export function reviewsLockBudget(
  env: Readonly<Record<string, string | undefined>>,
  maxMs: number = Number.POSITIVE_INFINITY,
  acquisition?: Acquisition,
): ReviewsLockBudget {
  return new ReviewsLockBudget(
    Math.min(
      configuredLockTimeout(env, LOCK_TIMEOUT_MS),
      Number.isNaN(maxMs) ? 0 : Math.max(0, maxMs),
    ),
    acquisition,
  );
}

/** `run`, one whole command, then the budget's wait in its `meter`, also when `run` throws. The
 * budget is the only timer: do not also pass `meter` to `underReviewsLock`. */
export function metered<T>(
  budget: ReviewsLockBudget,
  meter: LockMeter | undefined,
  run: () => T,
): T {
  try {
    return run();
  } finally {
    if (meter !== undefined) {
      meter.waitMs = budget.lockWaitMs;
      if (meter.attempts === 0) meter.attempts = budget.lockAttempts;
    }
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
