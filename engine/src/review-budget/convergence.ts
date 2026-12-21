export type ReviewBudgetState =
  | "ordinary"
  | "surgical_reserved"
  | "surgical_bound"
  | "final_pending"
  | "landed_review"
  | "redesign_required";

export type ReviewEvent =
  | "clean_full"
  | "clean_verified_delta"
  | "ci_hygiene_delta"
  | "converging_findings"
  | "diverging_findings"
  | "cap_convergent"
  | "cap_divergent"
  | "bind_surgical"
  | "surgical_clean"
  | "surgical_hard_fail"
  | "post_land_ci_delta"
  | "lineage_v3_monolith";

export type TransitionResult =
  | { ok: true; next: ReviewBudgetState }
  | { ok: false; error: "illegal-transition"; state: ReviewBudgetState; event: ReviewEvent };

export type ConvergenceAction =
  | "land"
  | "continue"
  | "hygiene-noop"
  | "reserve-surgical"
  | "bind-surgical"
  | "final-pending"
  | "redesign-required"
  | "illegal-transition";

export interface ConvergenceInput {
  state: ReviewBudgetState;
  round: number;
  maxRounds: number;
  verdict: "clean" | "findings";
  isDelta: boolean;
  verifiedCleanDelta?: boolean;
  ciHygieneOnly?: boolean;
  hardBlocking: number;
  followUpOrAccepted?: number;
  resolvedBlocking: number;
  newBlocking: number;
  consecutiveDivergingRounds: number;
  designGap: boolean;
  structuralRegression?: boolean;
  lineageV3Monolith?: boolean;
  surgicalSlotsRemaining: number;
  patchProdLoc?: number;
  surgicalMaxProdLoc?: number;
  surgicalMaxHardBlocking?: number;
  divergenceRoundLimit?: number;
}

export interface ConvergenceDecision {
  event: ReviewEvent;
  nextState: ReviewBudgetState;
  action: ConvergenceAction;
  charge: 0 | 1;
  allowSurgicalSlot: boolean;
  reason: string;
  transitionError?: "illegal-transition";
}

export const SURGICAL_MAX_HARD_BLOCKING = 2;
export const SURGICAL_MAX_PROD_LOC = 150;
export const DIVERGENCE_ROUND_LIMIT = 2;

export const REVIEW_BUDGET_TRANSITIONS = {
  ordinary: {
    clean_full: "landed_review",
    clean_verified_delta: "landed_review",
    ci_hygiene_delta: "ordinary",
    converging_findings: "ordinary",
    diverging_findings: "redesign_required",
    cap_convergent: "surgical_reserved",
    cap_divergent: "redesign_required",
    bind_surgical: null,
    surgical_clean: null,
    surgical_hard_fail: null,
    post_land_ci_delta: null,
    lineage_v3_monolith: "redesign_required",
  },
  surgical_reserved: {
    clean_full: null,
    clean_verified_delta: "landed_review",
    ci_hygiene_delta: "surgical_reserved",
    converging_findings: null,
    diverging_findings: "redesign_required",
    cap_convergent: null,
    cap_divergent: "redesign_required",
    bind_surgical: "surgical_bound",
    surgical_clean: null,
    surgical_hard_fail: null,
    post_land_ci_delta: null,
    lineage_v3_monolith: "redesign_required",
  },
  surgical_bound: {
    clean_full: null,
    clean_verified_delta: null,
    ci_hygiene_delta: "surgical_bound",
    converging_findings: null,
    diverging_findings: "redesign_required",
    cap_convergent: null,
    cap_divergent: "redesign_required",
    bind_surgical: null,
    surgical_clean: "final_pending",
    surgical_hard_fail: "redesign_required",
    post_land_ci_delta: null,
    lineage_v3_monolith: "redesign_required",
  },
  final_pending: {
    clean_full: "landed_review",
    clean_verified_delta: "landed_review",
    ci_hygiene_delta: "final_pending",
    converging_findings: null,
    diverging_findings: "redesign_required",
    cap_convergent: null,
    cap_divergent: "redesign_required",
    bind_surgical: null,
    surgical_clean: null,
    surgical_hard_fail: "redesign_required",
    post_land_ci_delta: null,
    lineage_v3_monolith: "redesign_required",
  },
  landed_review: {
    clean_full: null,
    clean_verified_delta: null,
    ci_hygiene_delta: "landed_review",
    converging_findings: null,
    diverging_findings: null,
    cap_convergent: null,
    cap_divergent: null,
    bind_surgical: null,
    surgical_clean: null,
    surgical_hard_fail: null,
    post_land_ci_delta: "final_pending",
    lineage_v3_monolith: "redesign_required",
  },
  redesign_required: {
    clean_full: null,
    clean_verified_delta: null,
    ci_hygiene_delta: null,
    converging_findings: null,
    diverging_findings: null,
    cap_convergent: null,
    cap_divergent: null,
    bind_surgical: null,
    surgical_clean: null,
    surgical_hard_fail: null,
    post_land_ci_delta: null,
    lineage_v3_monolith: null,
  },
} as const satisfies Record<ReviewBudgetState, Record<ReviewEvent, ReviewBudgetState | null>>;

export function transitionReviewBudget(
  state: ReviewBudgetState,
  event: ReviewEvent,
): TransitionResult {
  const next = REVIEW_BUDGET_TRANSITIONS[state][event];
  if (next === null) {
    return { ok: false, error: "illegal-transition", state, event };
  }
  return { ok: true, next };
}

function assertIntMin(
  value: number | undefined,
  fallback: number,
  min: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}`);
  }
  return value;
}

function hasValidPatchProdLoc(patchProdLoc: number | undefined): patchProdLoc is number {
  return typeof patchProdLoc === "number" && Number.isFinite(patchProdLoc) && patchProdLoc >= 0;
}

function isSurgicalEligible(
  input: ConvergenceInput,
  maxHardBlocking: number,
  maxProdLoc: number,
): boolean {
  if (!hasValidPatchProdLoc(input.patchProdLoc)) return false;
  return (
    input.hardBlocking <= maxHardBlocking &&
    !input.designGap &&
    input.surgicalSlotsRemaining >= 1 &&
    input.patchProdLoc <= maxProdLoc
  );
}

function decide(
  state: ReviewBudgetState,
  event: ReviewEvent,
  action: ConvergenceAction,
  charge: 0 | 1,
  allowSurgicalSlot: boolean,
  reason: string,
): ConvergenceDecision {
  const result = transitionReviewBudget(state, event);
  if (!result.ok) {
    return {
      event,
      nextState: state,
      action: "illegal-transition",
      charge: 0,
      allowSurgicalSlot: false,
      transitionError: "illegal-transition",
      reason: `Illegal transition ${state} -> ${event}; preserving state.`,
    };
  }
  return {
    event,
    nextState: result.next,
    action,
    charge,
    allowSurgicalSlot,
    reason,
  };
}

function evaluateClean(input: ConvergenceInput): ConvergenceDecision {
  if (input.state === "surgical_bound") {
    return decide(
      input.state,
      "surgical_clean",
      "final-pending",
      1,
      false,
      "Surgical fix passed clean; await final landing check.",
    );
  }
  if (input.isDelta) {
    if (input.verifiedCleanDelta === true) {
      return decide(
        input.state,
        "clean_verified_delta",
        "land",
        1,
        false,
        "Verified clean delta closes without delta-at-cap trap.",
      );
    }
    return decide(
      input.state,
      "converging_findings",
      "continue",
      0,
      false,
      "Unverified clean delta cannot land; verify delta or run a full review.",
    );
  }
  return decide(input.state, "clean_full", "land", 1, false, "Clean review ready for landing.");
}

function evaluateSurgicalBoundFindings(input: ConvergenceInput): ConvergenceDecision {
  if (input.hardBlocking === 0 && !input.designGap && input.structuralRegression !== true) {
    return decide(
      input.state,
      "surgical_clean",
      "final-pending",
      1,
      false,
      "Surgical fix has zero hard blockers (follow-up/accepted-risk tolerated).",
    );
  }
  return decide(
    input.state,
    "surgical_hard_fail",
    "redesign-required",
    1,
    false,
    "Surgical fix failed with hard blockers or structural gap.",
  );
}

export function evaluateConvergence(input: ConvergenceInput): ConvergenceDecision {
  const maxHardBlocking = assertIntMin(
    input.surgicalMaxHardBlocking,
    SURGICAL_MAX_HARD_BLOCKING,
    0,
    "surgicalMaxHardBlocking",
  );
  const maxProdLoc = assertIntMin(
    input.surgicalMaxProdLoc,
    SURGICAL_MAX_PROD_LOC,
    0,
    "surgicalMaxProdLoc",
  );
  const divergenceLimit = assertIntMin(
    input.divergenceRoundLimit,
    DIVERGENCE_ROUND_LIMIT,
    1,
    "divergenceRoundLimit",
  );
  if (input.state === "landed_review" && input.ciHygieneOnly === true) {
    return decide(
      input.state,
      "post_land_ci_delta",
      "final-pending",
      0,
      false,
      "Post-land CI hygiene delta requires focused delta verification.",
    );
  }
  if (input.ciHygieneOnly === true) {
    return decide(
      input.state,
      "ci_hygiene_delta",
      "hygiene-noop",
      0,
      false,
      "Mechanical CI hygiene delta carries zero review-budget charge.",
    );
  }
  if (input.lineageV3Monolith === true) {
    return decide(
      input.state,
      "lineage_v3_monolith",
      "redesign-required",
      1,
      false,
      "Lineage v3 monolith requires redesign and decomposition.",
    );
  }
  if (input.verdict === "clean") return evaluateClean(input);
  if (input.state === "surgical_bound") return evaluateSurgicalBoundFindings(input);
  if (
    input.state === "final_pending" &&
    (input.hardBlocking > 0 || input.designGap || input.structuralRegression === true)
  ) {
    return decide(
      input.state,
      "surgical_hard_fail",
      "redesign-required",
      1,
      false,
      "Blocking finding during final verification requires redesign.",
    );
  }

  const divergingStreak =
    input.newBlocking >= input.resolvedBlocking ? input.consecutiveDivergingRounds + 1 : 0;
  const isDiverging =
    input.designGap || input.structuralRegression === true || divergingStreak >= divergenceLimit;
  const atCap = input.round >= input.maxRounds;

  if (isDiverging) {
    return decide(
      input.state,
      atCap ? "cap_divergent" : "diverging_findings",
      "redesign-required",
      1,
      false,
      "Divergence circuit-breaker tripped; stop and redesign.",
    );
  }
  if (atCap) {
    if (isSurgicalEligible(input, maxHardBlocking, maxProdLoc)) {
      return input.state === "surgical_reserved"
        ? decide(
            input.state,
            "bind_surgical",
            "bind-surgical",
            1,
            true,
            "Bind reserved bounded surgical fix slot.",
          )
        : decide(
            input.state,
            "cap_convergent",
            "reserve-surgical",
            1,
            true,
            "Convergent at cap; reserve one bounded surgical fix slot.",
          );
    }
    return decide(
      input.state,
      "cap_divergent",
      "redesign-required",
      1,
      false,
      "At cap and ineligible for surgical fix slot.",
    );
  }
  return decide(
    input.state,
    "converging_findings",
    "continue",
    1,
    false,
    "Findings are converging within review round budget.",
  );
}
