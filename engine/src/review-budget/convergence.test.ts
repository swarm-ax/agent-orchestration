import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DIVERGENCE_ROUND_LIMIT,
  SURGICAL_MAX_HARD_BLOCKING,
  SURGICAL_MAX_PROD_LOC,
  evaluateConvergence,
  transitionReviewBudget,
  type ConvergenceInput,
  type ReviewBudgetState,
  type ReviewEvent,
} from "./entry.ts";

const ALL_STATES: readonly ReviewBudgetState[] = [
  "ordinary",
  "surgical_reserved",
  "surgical_bound",
  "final_pending",
  "landed_review",
  "redesign_required",
];

const ALL_EVENTS: readonly ReviewEvent[] = [
  "clean_full",
  "clean_verified_delta",
  "ci_hygiene_delta",
  "converging_findings",
  "diverging_findings",
  "cap_convergent",
  "cap_divergent",
  "bind_surgical",
  "surgical_clean",
  "surgical_hard_fail",
  "post_land_ci_delta",
  "lineage_v3_monolith",
];

const EXPECTED_MATRIX: Record<ReviewBudgetState, Record<ReviewEvent, ReviewBudgetState | null>> = {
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
    surgical_clean: "landed_review",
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
};

function baseInput(overrides: Partial<ConvergenceInput> = {}): ConvergenceInput {
  return {
    state: "ordinary",
    round: 1,
    maxRounds: 3,
    verdict: "findings",
    isDelta: false,
    hardBlocking: 1,
    resolvedBlocking: 2,
    newBlocking: 1,
    consecutiveDivergingRounds: 0,
    designGap: false,
    surgicalSlotsRemaining: 1,
    patchProdLoc: 40,
    ...overrides,
  };
}

void test("transitionReviewBudget matches the full state x event matrix", () => {
  for (const state of ALL_STATES) {
    for (const event of ALL_EVENTS) {
      const expected = EXPECTED_MATRIX[state][event];
      const actual = transitionReviewBudget(state, event);
      if (expected === null) {
        assert.deepEqual(actual, { ok: false, error: "illegal-transition", state, event });
      } else {
        assert.deepEqual(actual, { ok: true, next: expected });
      }
    }
  }
});

void test("hygiene delta carries zero review-budget charge and preserves state", () => {
  for (const state of [
    "ordinary",
    "surgical_reserved",
    "surgical_bound",
    "final_pending",
  ] as const) {
    const decision = evaluateConvergence(baseInput({ state, ciHygieneOnly: true }));
    assert.equal(decision.event, "ci_hygiene_delta");
    assert.equal(decision.action, "hygiene-noop");
    assert.equal(decision.charge, 0);
    assert.equal(decision.nextState, state);
    assert.equal(decision.allowSurgicalSlot, false);
  }
});

void test("post-land CI hygiene delta emits post_land_ci_delta and moves to final_pending", () => {
  const decision = evaluateConvergence(baseInput({ state: "landed_review", ciHygieneOnly: true }));
  assert.equal(decision.event, "post_land_ci_delta");
  assert.equal(decision.action, "final-pending");
  assert.equal(decision.charge, 0);
  assert.equal(decision.nextState, "final_pending");
  assert.equal(decision.allowSurgicalSlot, false);
});

void test("convergence input overrides surgical and divergence thresholds", () => {
  const surgicalWithOverride = evaluateConvergence(
    baseInput({
      round: 3,
      maxRounds: 3,
      hardBlocking: 3,
      patchProdLoc: 250,
      surgicalMaxHardBlocking: 3,
      surgicalMaxProdLoc: 250,
      surgicalSlotsRemaining: 1,
    }),
  );
  assert.equal(surgicalWithOverride.event, "cap_convergent");
  assert.equal(surgicalWithOverride.action, "reserve-surgical");
  assert.equal(surgicalWithOverride.allowSurgicalSlot, true);

  const divergeWithOverride = evaluateConvergence(
    baseInput({
      round: 2,
      maxRounds: 5,
      resolvedBlocking: 1,
      newBlocking: 2,
      consecutiveDivergingRounds: 1,
      divergenceRoundLimit: 3,
    }),
  );
  assert.equal(divergeWithOverride.event, "converging_findings");
  assert.equal(divergeWithOverride.action, "continue");
});

void test("convergence rejects invalid explicit numeric threshold overrides (F1)", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
    assert.throws(() => evaluateConvergence(baseInput({ surgicalMaxProdLoc: bad })), RangeError);
    assert.throws(
      () => evaluateConvergence(baseInput({ surgicalMaxHardBlocking: bad })),
      RangeError,
    );
    assert.throws(() => evaluateConvergence(baseInput({ divergenceRoundLimit: bad })), RangeError);
  }
  assert.throws(() => evaluateConvergence(baseInput({ divergenceRoundLimit: 0 })), RangeError);
});

void test("verified clean r3 delta avoids delta-at-cap trap and lands", () => {
  const decision = evaluateConvergence(
    baseInput({
      round: 3,
      maxRounds: 3,
      verdict: "clean",
      isDelta: true,
      verifiedCleanDelta: true,
      hardBlocking: 0,
    }),
  );
  assert.equal(decision.event, "clean_verified_delta");
  assert.equal(decision.action, "land");
  assert.equal(decision.nextState, "landed_review");
  assert.equal(decision.charge, 1);
});

void test("clean full review transitions ordinary to landed_review", () => {
  const decision = evaluateConvergence(
    baseInput({
      round: 1,
      verdict: "clean",
      isDelta: false,
      hardBlocking: 0,
    }),
  );
  assert.equal(decision.event, "clean_full");
  assert.equal(decision.action, "land");
  assert.equal(decision.nextState, "landed_review");
});

void test("divergence circuit-breaker trips on two consecutive diverging rounds", () => {
  const firstDiverge = evaluateConvergence(
    baseInput({
      round: 1,
      maxRounds: 4,
      resolvedBlocking: 1,
      newBlocking: 1,
      consecutiveDivergingRounds: 0,
    }),
  );
  assert.equal(firstDiverge.event, "converging_findings");
  assert.equal(firstDiverge.action, "continue");

  const secondDiverge = evaluateConvergence(
    baseInput({
      round: 2,
      maxRounds: 4,
      resolvedBlocking: 1,
      newBlocking: 2,
      consecutiveDivergingRounds: DIVERGENCE_ROUND_LIMIT - 1,
    }),
  );
  assert.equal(secondDiverge.event, "diverging_findings");
  assert.equal(secondDiverge.action, "redesign-required");
  assert.equal(secondDiverge.nextState, "redesign_required");

  const recovered = evaluateConvergence(
    baseInput({
      round: 2,
      maxRounds: 4,
      resolvedBlocking: 2,
      newBlocking: 1,
      consecutiveDivergingRounds: 1,
    }),
  );
  assert.equal(recovered.event, "converging_findings");
  assert.equal(recovered.action, "continue");
});

void test("design gap, structural regression, and lineage v3 monolith trigger redesign", () => {
  assert.equal(evaluateConvergence(baseInput({ designGap: true })).nextState, "redesign_required");
  assert.equal(
    evaluateConvergence(baseInput({ structuralRegression: true })).nextState,
    "redesign_required",
  );
  const monolith = evaluateConvergence(baseInput({ lineageV3Monolith: true }));
  assert.equal(monolith.event, "lineage_v3_monolith");
  assert.equal(monolith.nextState, "redesign_required");
});

void test("bounded surgical fix slot reserves, binds, tolerates follow-ups, and enforces limits", () => {
  const reserved = evaluateConvergence(
    baseInput({
      round: 3,
      maxRounds: 3,
      hardBlocking: SURGICAL_MAX_HARD_BLOCKING,
      patchProdLoc: SURGICAL_MAX_PROD_LOC,
      surgicalSlotsRemaining: 1,
      followUpOrAccepted: 3,
    }),
  );
  assert.equal(reserved.event, "cap_convergent");
  assert.equal(reserved.action, "reserve-surgical");
  assert.equal(reserved.allowSurgicalSlot, true);
  assert.equal(reserved.nextState, "surgical_reserved");

  const bound = evaluateConvergence(
    baseInput({
      state: "surgical_reserved",
      round: 3,
      maxRounds: 3,
      hardBlocking: 1,
      patchProdLoc: 80,
      surgicalSlotsRemaining: 1,
    }),
  );
  assert.equal(bound.event, "bind_surgical");
  assert.equal(bound.action, "bind-surgical");
  assert.equal(bound.nextState, "surgical_bound");

  const surgicalCleanWithFollowUps = evaluateConvergence(
    baseInput({
      state: "surgical_bound",
      verdict: "findings",
      hardBlocking: 0,
      followUpOrAccepted: 2,
    }),
  );
  assert.equal(surgicalCleanWithFollowUps.event, "surgical_clean");
  assert.equal(surgicalCleanWithFollowUps.action, "final-pending");
  assert.equal(surgicalCleanWithFollowUps.nextState, "final_pending");

  const surgicalHardFail = evaluateConvergence(
    baseInput({
      state: "surgical_bound",
      verdict: "findings",
      hardBlocking: 1,
    }),
  );
  assert.equal(surgicalHardFail.event, "surgical_hard_fail");
  assert.equal(surgicalHardFail.action, "redesign-required");
  assert.equal(surgicalHardFail.nextState, "redesign_required");

  const tooManyBlockers = evaluateConvergence(
    baseInput({ round: 3, maxRounds: 3, hardBlocking: SURGICAL_MAX_HARD_BLOCKING + 1 }),
  );
  assert.equal(tooManyBlockers.event, "cap_divergent");
  assert.equal(tooManyBlockers.allowSurgicalSlot, false);
  assert.equal(tooManyBlockers.nextState, "redesign_required");

  const tooLargePatch = evaluateConvergence(
    baseInput({ round: 3, maxRounds: 3, patchProdLoc: SURGICAL_MAX_PROD_LOC + 1 }),
  );
  assert.equal(tooLargePatch.event, "cap_divergent");
  assert.equal(tooLargePatch.allowSurgicalSlot, false);
  assert.equal(tooLargePatch.nextState, "redesign_required");

  const noSlotsLeft = evaluateConvergence(
    baseInput({ round: 3, maxRounds: 3, surgicalSlotsRemaining: 0 }),
  );
  assert.equal(noSlotsLeft.event, "cap_divergent");
  assert.equal(noSlotsLeft.allowSurgicalSlot, false);
  assert.equal(noSlotsLeft.nextState, "redesign_required");
});

void test("evaluateConvergence fails closed on illegal transitions (F1)", () => {
  const landedFindings = evaluateConvergence(
    baseInput({
      state: "landed_review",
      round: 3,
      maxRounds: 3,
      hardBlocking: 1,
      patchProdLoc: 20,
      surgicalSlotsRemaining: 1,
    }),
  );
  assert.equal(landedFindings.action, "illegal-transition");
  assert.equal(landedFindings.transitionError, "illegal-transition");
  assert.equal(landedFindings.allowSurgicalSlot, false);
  assert.equal(landedFindings.charge, 0);
  assert.equal(landedFindings.nextState, "landed_review");

  const redesignClean = evaluateConvergence(
    baseInput({
      state: "redesign_required",
      round: 1,
      verdict: "clean",
      hardBlocking: 0,
    }),
  );
  assert.equal(redesignClean.action, "illegal-transition");
  assert.equal(redesignClean.transitionError, "illegal-transition");
  assert.equal(redesignClean.allowSurgicalSlot, false);
  assert.equal(redesignClean.charge, 0);
  assert.equal(redesignClean.nextState, "redesign_required");
});

void test("unverified clean delta does not land or emit clean_full (F2)", () => {
  const unverified = evaluateConvergence(
    baseInput({
      state: "ordinary",
      round: 3,
      maxRounds: 3,
      verdict: "clean",
      isDelta: true,
      verifiedCleanDelta: false,
      hardBlocking: 0,
    }),
  );
  assert.notEqual(unverified.event, "clean_full");
  assert.notEqual(unverified.nextState, "landed_review");
  assert.equal(unverified.action, "continue");
  assert.equal(unverified.charge, 0);
  assert.equal(unverified.nextState, "ordinary");
});

void test("missing or invalid patchProdLoc fails closed and does not bind surgical slot (F3)", () => {
  const { patchProdLoc: _omitted, ...withoutLoc } = baseInput({
    state: "surgical_reserved",
    round: 3,
    maxRounds: 3,
    hardBlocking: 1,
    surgicalSlotsRemaining: 1,
  });
  const cases: ConvergenceInput[] = [
    withoutLoc,
    { ...withoutLoc, patchProdLoc: Number.NaN },
    { ...withoutLoc, patchProdLoc: Number.POSITIVE_INFINITY },
    { ...withoutLoc, patchProdLoc: -1 },
  ];
  for (const input of cases) {
    const decision = evaluateConvergence(input);
    assert.notEqual(decision.action, "bind-surgical");
    assert.notEqual(decision.nextState, "surgical_bound");
    assert.equal(decision.allowSurgicalSlot, false);
    assert.equal(decision.nextState, "redesign_required");
  }
});

void test("final_pending with blocking findings emits surgical_hard_fail (P2-1)", () => {
  for (const round of [2, 3]) {
    const decision = evaluateConvergence(
      baseInput({
        state: "final_pending",
        round,
        maxRounds: 3,
        verdict: "findings",
        hardBlocking: 1,
      }),
    );
    assert.equal(decision.event, "surgical_hard_fail");
    assert.equal(decision.action, "redesign-required");
    assert.equal(decision.nextState, "redesign_required");
    assert.equal(decision.transitionError, undefined);
  }
});

void test("final_pending with zero hard blockers lands via surgical_clean (P3-2)", () => {
  const decision = evaluateConvergence(
    baseInput({
      state: "final_pending",
      round: 3,
      maxRounds: 3,
      verdict: "findings",
      hardBlocking: 0,
      followUpOrAccepted: 2,
    }),
  );
  assert.equal(decision.event, "surgical_clean");
  assert.equal(decision.action, "land");
  assert.equal(decision.nextState, "landed_review");
  assert.equal(decision.charge, 1);
  assert.equal(decision.transitionError, undefined);
});
