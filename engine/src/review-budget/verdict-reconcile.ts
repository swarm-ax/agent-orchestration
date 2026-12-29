// Production CARB convergence chaining, corrected-verdict acceptance, and adjudicated-verdict
// reconciliation matching `orch_review_carb.evaluate_carb_decision` and
// `orch_review_correction.{_nonblocking_correction_only,accept_verdict,reconcile_adjudicated_verdict}`.
import { activeCapBinding, transitionCap, type CapFacts } from "../commands/landing/cap-state.ts";
import { PyValueError } from "../commands/landing/forge/errors.ts";
import { projectedCounts, truthy, type Row } from "../commands/review/projection.ts";
import {
  evaluateConvergence,
  type ConvergenceDecision,
  type ConvergenceInput,
  type ReviewBudgetState,
} from "./convergence.ts";

export interface CarbDecision extends ConvergenceDecision {
  readonly resolutionChain?: readonly ReviewBudgetState[];
}

/** `_nonblocking_correction_only`: true iff the verdict executed cleanly or has only allowed nonblocking classes. */
export function isNonblockingCorrectionOnly(row: Row, options: Row): boolean {
  if (truthy(row.unexecuted)) return false;
  if (row.result !== "clean" && row.result !== "findings") return false;
  const counts = projectedCounts(row, options);
  const kinds = counts === null || counts === undefined ? [] : Object.keys(counts);
  if (kinds.length === 0) return row.result === "clean";
  const allowed = options.after_cap_nonblocking;
  return Array.isArray(allowed) && kinds.every((k) => allowed.includes(k));
}

/** `evaluate_carb_decision`: evaluate CARB convergence, chaining `surgical_bound -> final_pending -> landed_review`. */
export function evaluateCarbDecision(input: ConvergenceInput): CarbDecision {
  const decision = evaluateConvergence(input);
  if (
    input.state === "surgical_bound" &&
    decision.transitionError === undefined &&
    decision.nextState === "final_pending"
  ) {
    const resolved = evaluateConvergence({
      ...input,
      state: "final_pending",
      verdict: "clean",
      isDelta: false,
      hardBlocking: 0,
      designGap: false,
      structuralRegression: false,
      ciHygieneOnly: false,
      lineageV3Monolith: false,
    });
    return {
      ...resolved,
      resolutionChain: ["surgical_bound", "final_pending", resolved.nextState],
    };
  }
  return decision;
}

/** `accept_verdict`: record a bound post-cap verdict, updating `cap_decision` and `carb_state` for fix cycles. */
export function acceptCorrectedVerdict(
  facts: CapFacts,
  row: Record<string, unknown>,
  options: Row,
): CapFacts {
  const binding = activeCapBinding(facts);
  if (binding === null) {
    throw new PyValueError("restore the final review binding and rerun land-check");
  }
  const nonblocking = isNonblockingCorrectionOnly(row, options);
  if (facts.fixOrigin !== null) {
    if (!nonblocking) row.cap_decision = "close-and-redesign";
    const hardBlocking = nonblocking ? 0 : 1;
    const effectiveClean = nonblocking && row.cap_decision !== "close-and-redesign";
    const maxRounds = typeof options.max_rounds === "number" ? options.max_rounds : 3;
    const decision = evaluateCarbDecision({
      state: "surgical_bound",
      round: maxRounds,
      maxRounds,
      verdict: effectiveClean ? "clean" : "findings",
      isDelta: false,
      hardBlocking,
      resolvedBlocking: 0,
      newBlocking: hardBlocking,
      consecutiveDivergingRounds: 0,
      designGap: row.result === "design-gap",
      structuralRegression: row.result === "regression",
      surgicalSlotsRemaining: 0,
    });
    row.carb_state = decision.nextState;
    if (decision.action === "redesign-required") row.cap_decision = "close-and-redesign";
  }
  const transitioned = transitionCap(facts, {
    tag: "intent",
    event: "RECORD",
    evidence: {
      tag: "verdict",
      binding,
      receipt: String(row.run_id),
      clean: row.cap_decision === "land",
    },
  });
  if (transitioned.tag === "rejected") {
    throw new PyValueError(
      "restore consistent review-cap reservations and their original reviewer receipts, then rerun land-check",
    );
  }
  return transitioned;
}

/** `reconcile_adjudicated_verdict`: flip a closed cap verdict back to `land` / `landed_review` once nonblocking. */
export function reconcileAdjudicatedVerdict(
  row: Record<string, unknown>,
  options: Row,
  previous?: Row | null,
): boolean {
  if (truthy(previous) || !truthy(row.cap_cycle) || row.cap_decision !== "close-and-redesign") {
    return false;
  }
  if (!isNonblockingCorrectionOnly(row, options)) return false;
  row.cap_decision = "land";
  if (Object.hasOwn(row, "carb_state") || truthy(row.cap_cycle)) row.carb_state = "landed_review";
  return true;
}
