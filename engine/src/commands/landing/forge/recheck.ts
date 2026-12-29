// `orch_landing_base.recheck_ledger_before_execution` (B7a P8a, Architect #52 point 3).
import { LEDGER_LOCK } from "../../ledger/store.ts";
import { Defer } from "../../review/report-text.ts";
import {
  ReviewsLockTimeoutError,
  metered,
  type LockMeter,
  reviewsLockBudget,
  underReviewsLock,
  type ReviewsLockBudget,
} from "../../review/reviews-lock.ts";
import { HOLD, stop, type LandingStop } from "../stop.ts";
import { PyTimeoutError, reviewsLockPath, type Locks } from "./state-files.ts";

export type RevalidateFn = () => LandingStop | null;
export const LANDING_RECHECK_ATTEMPTS = 8;
export type RecheckPorts = {
  readonly lock: <T>(dl: number | undefined, work: () => T) => T;
  readonly revision: () => unknown;
  readonly advanceIfUnaffected?: (current: unknown) => boolean;
  readonly reloadUnlocked?: () => unknown;
  readonly refreshLocked: () => void;
};

type LandingReviewsLock = Pick<RecheckPorts, "lock"> & {
  publish: (dl: number | undefined, work: () => boolean, approved: string) => boolean;
  shared: Locks;
  reset: () => void;
};

/** Used by every reviews-lock acquisition of a land-check invocation. */
export function landingReviewsLock(
  env: Readonly<Record<string, string | undefined>>,
  realpath: () => string,
  monotonic: () => number,
  before: () => (() => void) | undefined,
  meter?: LockMeter,
): LandingReviewsLock {
  let budget: ReviewsLockBudget | undefined;
  let deadline: number | undefined;
  const remainingMs = () =>
    deadline === undefined ? Number.POSITIVE_INFINITY : (deadline - monotonic()) * 1000;
  let publishing = false;
  const begin = (dl: number | undefined, resolve: () => string) => {
    deadline = dl;
    const active = (budget ??= reviewsLockBudget(env, Math.min(remainingMs(), 30_000), {
      before: () => (publishing ? undefined : before()),
      remainingMs,
    }));
    const real = resolve();
    const check = (path: string) => {
      if (remainingMs() <= 0) throw new ReviewsLockTimeoutError(path, active.limitMs, true);
    };
    check(reviewsLockPath(real));
    return { real, active, check };
  };
  const shared: Locks = {
    lock<T>(path: string, work: () => T): T {
      const active = (budget ??= reviewsLockBudget(env, Math.min(remainingMs(), 30_000), {
        before: () => (publishing ? undefined : before()),
        remainingMs,
      }));
      const prev = publishing;
      publishing = true;
      try {
        return metered(active, meter, () => active.lock(path, work));
      } finally {
        publishing = prev;
      }
    },
    tryLock<T>(path: string, work: () => T): { readonly value: T } | undefined {
      try {
        return { value: shared.lock(path, work) };
      } catch (err) {
        if (err instanceof ReviewsLockTimeoutError) throw new PyTimeoutError(err.message);
        throw err;
      }
    },
  };
  return {
    shared,
    reset: () => {
      budget = undefined;
    },
    lock<T>(dl: number | undefined, work: () => T): T {
      const { real, active, check } = begin(dl, realpath);
      return metered(active, meter, () =>
        underReviewsLock(real, active, () => {
          check(reviewsLockPath(real));
          return work();
        }),
      );
    },
    publish(dl, work, approved) {
      const { real, active, check } = begin(dl, () => approved);
      const path = real + LEDGER_LOCK;
      publishing = true;
      try {
        return metered(active, meter, () =>
          underReviewsLock(real, active, () => {
            check(reviewsLockPath(real));
            return active.lock(path, () => {
              check(path);
              return work();
            });
          }),
        );
      } finally {
        publishing = false;
      }
    },
  };
}

type LockTimeoutResult = {
  status: "handled";
  exitCode: number;
  stdout: string;
  stderr: string;
};

export function reviewsLockTimeoutResult(err: unknown): LockTimeoutResult | undefined {
  if (!(err instanceof ReviewsLockTimeoutError)) return undefined;
  const [exitCode, action] = err.deadlineExpired
    ? [3, "wait-checks budget expired"]
    : [1, `${err.message}; check active orch processes and rerun land-check`];
  return {
    status: "handled" as const,
    exitCode,
    stdout: `action: ${action}\n`,
    stderr: "",
  };
}

const none = (a: Readonly<Record<string, unknown>>, k: string): boolean =>
  a[k] === undefined || a[k] === null;

/** Structural equality for ledger revision tokens (strings, numbers, or nested tuples). */
export function sameRevision(l: unknown, r: unknown): boolean {
  if (Object.is(l, r)) return true;
  const both = Array.isArray(l) && Array.isArray(r) && l.length === r.length;
  return both && l.every((x, i) => sameRevision(x, r[i]));
}

/** `recheck_ledger_before_execution(core, a, ledger_path, deadline=..., on_stable=...)`. */
export function recheckLedger(
  a: Record<string, unknown>,
  ports?: RecheckPorts,
  dl?: number,
  onStable?: () => void,
): LandingStop | null {
  if (none(a, "_landing_evidence_revision") || none(a, "_revalidate_ledger_decision")) {
    onStable?.();
    return null;
  }
  const revalidate = a["_revalidate_ledger_decision"];
  if (typeof revalidate !== "function" || ports === undefined)
    throw new Defer("ledger recheck requires recheck ports and callable revalidator");
  for (let i = 0; i < LANDING_RECHECK_ATTEMPTS; i++) {
    let current: unknown;
    const stable = ports.lock(dl, () => {
      const cur = ports.revision();
      current = cur;
      if (
        sameRevision(cur, a["_landing_evidence_revision"]) ||
        ports.advanceIfUnaffected?.(cur) === true
      ) {
        a["_landing_evidence_revision"] = cur;
        onStable?.();
        return true;
      }
      return false;
    });
    if (stable) return null;
    if (ports.reloadUnlocked) current = ports.reloadUnlocked();
    else ports.refreshLocked();
    a["_landing_evidence_revision"] = current;
    const held = (revalidate as RevalidateFn)();
    if (held !== null) return held;
  }
  return stop(HOLD + "review ledger changed continuously during verification; rerun land-check", 3);
}
