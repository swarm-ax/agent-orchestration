import { cleanRef } from "../../projection/clean-ref.ts";
import type { Entry } from "../review/ledger-read.ts";
import { reviewOutcome, type ReviewOptions } from "../review/outcome.ts";
import { truthy, type Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import { ReviewsLockTimeoutError } from "../review/reviews-lock.ts";
import { deferralReason } from "../shared/result.ts";
import { LANDING_RECHECK_ATTEMPTS } from "./forge/recheck.ts";
import type { PlanEvidence } from "./plan-evidence.ts";
import { HOLD, INPUTS_CHANGED, LandingError } from "./stop.ts";

export type PublishPlan = (path: string, receipt: string) => void;
type Decision = string | null | PlanEvidence;
type Project = (entries: readonly Entry[], fresh: boolean) => Decision;
type Settle = {
  hold: (reason: string, action: string) => number;
  reset: () => void;
  onTimeout: () => void;
  retry: () => string;
};

const deferred = (error: unknown): boolean =>
  error instanceof Defer || deferralReason(error) !== undefined;
class PlanChanged extends Defer {}
class PlanChurn extends Defer {}

export type PlanSession = {
  admit: (project: Project, entries: readonly Entry[]) => string | null;
  reloading: () => void;
  refresh: (entries: readonly Entry[]) => boolean;
  held: () => string | null;
  evidence: () => PlanEvidence | undefined;
  label: () => string | undefined;
  refreshes: () => boolean;
  revalidates: () => boolean;
  publisher: (locked: (work: () => void) => boolean) => PublishPlan | undefined;
  settle: (s: Settle, decide: () => number) => number;
};

export function planSession(publish: PublishPlan | undefined): PlanSession {
  let project: Project | undefined;
  let hold: string | null = null;
  let bound: PlanEvidence | undefined;
  let [started, reloads] = [false, 0];
  const decide = (entries: readonly Entry[], fresh: boolean): void => {
    if (project === undefined) throw new Defer("plan transfer admission");
    const decision = project(entries, fresh);
    hold = typeof decision === "string" ? decision : null;
    bound = decision === null || typeof decision === "string" ? undefined : decision;
  };
  const settled = (s: Settle, error: unknown): number => {
    s.reset();
    if (error instanceof ReviewsLockTimeoutError) {
      s.onTimeout();
      if (error.deadlineExpired)
        return s.hold("checks-pending", HOLD + "wait-checks budget expired");
      const wait = `wait for the orch process holding ${error.path}, then rerun`;
      return s.hold("review-ledger", `${HOLD}${wait}; the lock stayed busy`);
    }
    if (publish === undefined) throw error;
    if (error instanceof PlanChurn)
      return s.hold(
        "review-ledger",
        HOLD + "rerun the command; review ledger changed continuously",
      );
    if (!deferred(error)) throw error;
    const changed =
      error instanceof Defer && error.message === INPUTS_CHANGED
        ? "the checkout or landing policy changed during verification"
        : reloads > 0
          ? "the review ledger changed during verification"
          : "the landing evidence could not be verified";
    return s.hold("review-ledger", `${HOLD}${changed}; rerun ${s.retry()}`);
  };
  return {
    admit(next, entries) {
      project = next;
      decide(entries, publish !== undefined);
      if (bound !== undefined && publish === undefined)
        throw new Defer("plan transfer requires bound reviews");
      return hold;
    },
    reloading() {
      reloads++;
    },
    refresh(entries) {
      try {
        decide(entries, true);
      } catch (error) {
        if (publish !== undefined || !deferred(error)) throw error;
        [hold, bound] = [null, undefined];
      }
      if (publish !== undefined && hold === null && reloads >= LANDING_RECHECK_ATTEMPTS)
        throw new PlanChurn("plan churn");
      return hold === null;
    },
    held: () => hold,
    evidence: () => bound,
    label() {
      const label = bound?.binding.label;
      return label === undefined ? undefined : (cleanRef(label) ?? label);
    },
    refreshes: () => started && project !== undefined,
    revalidates: () => started && project !== undefined && publish !== undefined,
    publisher(locked) {
      if (publish === undefined) return undefined;
      return (path, receipt) => {
        if (!locked(() => publish(path, receipt))) throw new PlanChanged("plan ledger changed");
      };
    },
    settle(s, run) {
      started = true;
      for (;;) {
        try {
          return run();
        } catch (error) {
          if (!(error instanceof PlanChanged)) return settled(s, error);
          s.reset();
        }
      }
    },
  };
}

type Reviews = readonly (readonly [number, Row])[];
type Matched = {
  reviews: Reviews;
  head: string;
  inheritedFindings: readonly Row[];
  lines: readonly string[];
};
export function settledRounds(
  rows: readonly Row[],
  range: Readonly<Record<string, unknown>>,
  options: unknown,
  match: (clean: readonly Row[]) => Matched,
): Matched {
  const kept: (readonly [number, Row])[] = [];
  let [unbound, dirty] = [0, 0];
  for (const [i, row] of rows.entries()) {
    const n = i + 1;
    if (!truthy(row.base)) unbound = n;
    else if (row.dirty === false) kept.push([n, row]);
    else if (
      row.base !== range["base"] ||
      row.head !== range["head"] ||
      reviewOutcome(row, n, options as ReviewOptions) !== "clean"
    )
      throw new Defer("plan transfer dirty round");
    else dirty = n;
  }
  if (kept.length === rows.length) return match(rows);
  const last = kept.at(-1)?.[0] ?? 0;
  if (last === 0 || dirty > last) throw new Defer("plan transfer dirty round");
  const found = match(kept.map(([, row]) => row));
  if (found.reviews.length === 0) throw new Defer("plan transfer dirty round");
  const reviews = found.reviews.map(([n, row]) => [kept[n - 1]?.[0] ?? n, row] as const);
  if (unbound > (reviews.at(-1)?.[0] ?? 0))
    throw new LandingError("record range evidence for the latest unbound review before landing");
  return { ...found, reviews };
}
