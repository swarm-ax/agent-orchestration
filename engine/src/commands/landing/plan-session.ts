// A plan landing that writes a receipt: the ledger it approved must still be the ledger when the
// receipt replaces the previous one. A change is decided again from `projectPlan`; what cannot be
// decided, or never settles, is a hold that names the rerun.
import type { Entry } from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { ReviewsLockTimeoutError } from "../review/reviews-lock.ts";
import { deferralReason } from "../shared/result.ts";
import { named, type LandArgs } from "./command.ts";
import { LANDING_RECHECK_ATTEMPTS } from "./forge/recheck.ts";
import type { projectPlan } from "./plan-projection.ts";
import type { IdentityRouter } from "./ports.ts";
import { publishReceipt, type ReceiptRequest } from "./receipt-publication.ts";
import { HOLD, INPUTS_CHANGED } from "./stop.ts";

type Projection = ReturnType<typeof projectPlan>;
type Ports = Pick<
  ReceiptRequest,
  "locks" | "realpath" | "current" | "inputs" | "finalInputs" | "checkDeadline"
> & {
  readonly stage: NonNullable<ReceiptRequest["output"]>["stage"];
  readonly deadline: () => number | undefined;
};
type Settle = Readonly<{
  hold: (reason: string, action: string) => number;
  reset: () => void;
  onTimeout: (() => void) | undefined;
  retry: () => string;
}>;
export type PlanSession = Readonly<{
  /** The live range of the decision; `prepareTarget` reads it again before the receipt. */
  watch: (ledger: string, prepareTarget: ReceiptRequest["prepareTarget"]) => void;
  pin: (probe: () => void) => void;
  bind: (project: (entries: readonly Entry[]) => Projection) => void;
  /** The first decision also needs the exact admission; every decision reads the projection. */
  started: () => boolean;
  reloading: () => void;
  refresh: (entries: readonly Entry[]) => boolean;
  /** Once started, the projection's refusal replaces the first admission. */
  route: (first: IdentityRouter) => IdentityRouter;
  authors: () => Extract<Projection, { kind: "inputs" }>["authors"] | undefined;
  invalidated: () => boolean;
  publish: (target: string, bytes: string, validateEffect: () => void) => void;
  settle: (s: Settle, decide: () => number) => number;
}>;

class PlanChanged extends Defer {}
class PlanChurn extends Defer {}

const approves = (found: Projection): boolean =>
  found.kind === "inputs" &&
  (found.cap.decision.decision ?? null) === null &&
  !found.unbound &&
  found.findings.length === 0 &&
  found.independent.length > 0;

function settled(s: Settle, error: unknown, reloads: number): number {
  s.reset();
  if (error instanceof ReviewsLockTimeoutError) {
    s.onTimeout?.();
    if (error.deadlineExpired) return s.hold("checks-pending", HOLD + "wait-checks budget expired");
    const wait = `wait for the orch process holding ${error.path}, then rerun`;
    return s.hold("review-ledger", `${HOLD}${wait}; the lock stayed busy`);
  }
  if (!(error instanceof Defer) && deferralReason(error) === undefined) throw error;
  let why = "the landing evidence could not be verified";
  if (error instanceof PlanChurn) why = "review ledger changed continuously";
  else if (error instanceof Defer && error.message === INPUTS_CHANGED)
    why = "the target, range, checkout or landing policy changed during verification";
  else if (reloads > 0) why = "the review ledger changed during verification";
  return s.hold("review-ledger", `${HOLD}${why}; rerun ${s.retry()}`);
}

/** Only a plan landing that writes a receipt has one. */
export function planSession(a: LandArgs, ports: Ports): PlanSession | undefined {
  if (!named(a, "plan_ref") || !named(a, "write_receipt")) return undefined;
  let [started, invalidated, reloads, ledger] = [false, false, 0, ""];
  let probe: (() => void) | undefined;
  let prepareTarget: ReceiptRequest["prepareTarget"] | undefined;
  let project: ((entries: readonly Entry[]) => Projection) | undefined;
  let found: Projection | undefined;
  return {
    watch(real, prepare) {
      [ledger, prepareTarget] = [real, prepare];
    },
    pin(check) {
      probe ??= check;
    },
    bind(next) {
      project = next;
    },
    started: () => started,
    reloading() {
      if (++reloads >= LANDING_RECHECK_ATTEMPTS) throw new PlanChurn("plan churn");
      invalidated = false;
    },
    refresh(entries) {
      if (project === undefined) throw new Defer("plan transfer admission");
      found = undefined;
      found = project(entries);
      return found.kind === "inputs";
    },
    route: (first) => ({
      admissionHold(repo) {
        if (!started) return first.admissionHold(repo);
        return found?.kind === "refused" ? found.action : null;
      },
      bundle: () => first.bundle(),
    }),
    authors: () => (found?.kind === "inputs" ? found.authors : undefined),
    invalidated: () => invalidated,
    publish(target, bytes, validateEffect) {
      if (prepareTarget === undefined || probe === undefined) throw new Defer(INPUTS_CHANGED);
      if (found === undefined || !approves(found)) throw new Defer("plan projection");
      const { stage, deadline, ...checks } = ports;
      const output = { target, bytes, stage };
      const request = {
        ...checks,
        deadline: deadline(),
        ledger,
        prepareTarget,
        probe,
        validateEffect,
      };
      if (publishReceipt({ ...request, output }) === "published") return;
      invalidated = true;
      throw new PlanChanged("review ledger changed");
    },
    settle(s, decide) {
      started = true;
      for (;;) {
        try {
          return decide();
        } catch (error) {
          if (!(error instanceof PlanChanged)) return settled(s, error, reloads);
          s.reset();
        }
      }
    },
  };
}
