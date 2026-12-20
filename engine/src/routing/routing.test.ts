import assert from "node:assert/strict";
import { test } from "node:test";

import {
  computeLinUcbScore,
  enforcePavaMonotonicity,
  estimateTtwP90,
  evaluateConformalEscalation,
  evaluateShadowArena,
  fitRaschAbility,
  scorePoolAdjusted,
  selectSubmodularReviewers,
  shouldRunFreeSurplusAudit,
  updateShadowPrices,
} from "./entry.ts";
import type { ArenaEvent, ComplementarityReviewer, RoutingPool, ShadowRouter } from "./entry.ts";

const shared: RoutingPool = {
  id: "shared",
  poolClass: "shared",
  capacity: 100,
  remaining: 25,
  safePaceRatio: 0.5,
};

void test("dual updates use aggregate pool usage and project onto the non-negative axis", () => {
  const other = { ...shared, id: "other" };
  const emergency: RoutingPool = { ...shared, id: "emergency", poolClass: "emergency" };
  const prices = updateShadowPrices(
    [shared, other, emergency],
    [
      { poolId: shared.id, shadowPrice: 1, usageRatio: 0.75 },
      { poolId: other.id, shadowPrice: 1, usageRatio: 0 },
      { poolId: emergency.id, shadowPrice: 1, usageRatio: 1 },
    ],
    4,
  );
  assert.deepEqual(
    [...prices],
    [
      ["shared", 2],
      ["other", 0],
      ["emergency", 0],
    ],
  );
  assert.equal(
    updateShadowPrices([shared], [{ poolId: shared.id, usageRatio: NaN }]).get(shared.id),
    0,
  );
  assert.equal(
    updateShadowPrices(
      [shared],
      [
        {
          poolId: shared.id,
          usageRatio: 1,
          shadowPrice: Number.MAX_VALUE,
        },
      ],
      Number.MAX_VALUE,
    ).get(shared.id),
    Number.MAX_VALUE,
  );
});

void test("effort is priced elastically, with shared capacity reserved for sole-capability dispatches", () => {
  assert.equal(scorePoolAdjusted(10, shared, 2, 2, false), 6);
  assert.equal(scorePoolAdjusted(10, shared, 3, 2, false), 4);
  assert.equal(scorePoolAdjusted(10, shared, 5, 2, false), 0);
  assert.equal(scorePoolAdjusted(10, shared, 6, 2, false), null);
  assert.equal(scorePoolAdjusted(10, shared, 25, 2, true), 10);
  assert.equal(scorePoolAdjusted(10, { ...shared, reserveRatio: 0.1 }, 6, 2, false), -2);
  assert.equal(scorePoolAdjusted(10, { ...shared, poolClass: "metered" }, 25, 2, false), 10);
  assert.equal(scorePoolAdjusted(10, shared, 26, 0, true), null);
  assert.equal(scorePoolAdjusted(10, shared, 2, Number.MAX_VALUE, false), -Number.MAX_VALUE);
  assert.equal(scorePoolAdjusted(10, shared, NaN, 2, true), null);
});

void test("Rasch distinguishes ability and respects MNAR weights", () => {
  const strong = fitRaschAbility([
    { difficulty: 0, outcome: 1 },
    { difficulty: 1, outcome: 1 },
  ]);
  const weak = fitRaschAbility([
    { difficulty: 0, outcome: 0 },
    { difficulty: 1, outcome: 0 },
  ]);
  assert.ok(strong > 0 && weak < 0);
  assert.equal(fitRaschAbility([{ difficulty: 0, outcome: 1, weight: 0 }]), 0);
  const downweighted = fitRaschAbility([{ difficulty: 0, outcome: 0.9, weight: 0.5 }]);
  assert.ok(downweighted > 0 && downweighted < strong);
  assert.throws(() => fitRaschAbility([{ difficulty: 0, outcome: NaN }]), RangeError);
});

void test("PAVA pools adjacent violations with their exact weighted means", () => {
  const levels = ["low", "medium", "high", "xhigh"];
  assert.deepEqual(enforcePavaMonotonicity(levels, [4, 2, 0, 6]), [2, 2, 2, 6]);
  assert.deepEqual(enforcePavaMonotonicity(levels, [1, 8, 4, 9], [1, 1, 3, 1]), [1, 5, 5, 9]);
  assert.throws(() => enforcePavaMonotonicity(levels, [1]), RangeError);
});

const security: ComplementarityReviewer = {
  id: "security",
  stage: 1,
  tierEligible: true,
  probabilities: { security: 1 },
};
const falsePass: ComplementarityReviewer = {
  ...security,
  id: "false-pass",
  probabilities: { "false-pass": 0.9 },
};

void test("coverage favors orthogonal reviewers within each stage", () => {
  const duplicate = { ...security, id: "same", probabilities: { security: 0.95 } };
  const ineligible = { ...falsePass, id: "ineligible", tierEligible: false };
  const risks = { security: 1, "false-pass": 1 };
  assert.deepEqual(
    selectSubmodularReviewers([duplicate, falsePass, security, ineligible], [], risks, 2),
    [security, falsePass],
  );
  assert.deepEqual(selectSubmodularReviewers([duplicate, falsePass], [security], risks, 1), [
    falsePass,
  ]);
});

void test("review stages take precedence over coverage and the selection never goes backwards", () => {
  const stages = [6, 5, 4, 3, 2, 1] as const;
  const reviewers = stages.map((stage) => ({
    ...security,
    id: String(stage),
    stage,
    probabilities: { security: stage / 6 },
  }));
  const selectStages = (selected: readonly ComplementarityReviewer[]) =>
    selectSubmodularReviewers(reviewers, selected, { security: 1 }, 7).map(({ stage }) => stage);
  assert.deepEqual(selectStages([]), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(selectStages([{ ...security, id: "3", stage: 3 }]), [4, 5, 6]);
});

void test("TTW increases with service waves and overdispersion", () => {
  const idle = { inFlight: 0, concurrency: 2, meanMs: 100, varianceMs: 0 };
  assert.equal(estimateTtwP90(idle), 100);
  assert.equal(estimateTtwP90({ ...idle, inFlight: 1 }), 100);
  assert.equal(estimateTtwP90({ ...idle, inFlight: 2 }), 200);
  const queued = { ...idle, inFlight: 2, varianceMs: 100 };
  assert.ok(estimateTtwP90(queued) > estimateTtwP90({ ...queued, inFlight: 0 }));
  assert.ok(estimateTtwP90({ ...queued, varianceMs: 400 }) > estimateTtwP90(queued));
  assert.equal(estimateTtwP90({ ...idle, meanMs: 0 }), 0);
  assert.throws(() => estimateTtwP90({ ...idle, concurrency: 0 }), RangeError);
});

void test("arena replay compares the same frozen snapshots and reports signed deltas", () => {
  const options = [
    { id: "live", score: 1, estimatedCost: 3, estimatedLatencyMs: 20 },
    { id: "higher", score: 2, estimatedCost: 1, estimatedLatencyMs: 10 },
    { id: "lower", score: 0, estimatedCost: 7, estimatedLatencyMs: 50 },
  ];
  const events: ArenaEvent[] = [
    { snapshot: { options }, liveChoiceId: "live" },
    { snapshot: { options }, liveChoiceId: "higher" },
    { snapshot: { options, taskShape: { complexity: 1 } }, liveChoiceId: "higher" },
  ];
  const routers: ShadowRouter[] = [
    {
      id: "candidate",
      choose: ({ options: snapshotOptions, taskShape }) => {
        assert.ok(Object.isFrozen(snapshotOptions) && snapshotOptions.every(Object.isFrozen));
        return taskShape ? "lower" : "higher";
      },
    },
  ];
  const expected = [
    {
      routerId: "candidate",
      wins: 1,
      ties: 1,
      losses: 1,
      estimatedCostDelta: 4,
      estimatedLatencyDeltaMs: 30,
    },
  ];
  assert.deepEqual(evaluateShadowArena(events, routers), expected);
  assert.deepEqual(evaluateShadowArena(events, routers), expected);
  assert.equal(Object.isFrozen(options), false);
});

void test("surplus audits require opt-in and usable expiring shared quota", () => {
  const quota = { isExpiringQuota: true, remainingRatio: 0.4, emergency: false };
  assert.equal(shouldRunFreeSurplusAudit(quota), false);
  const enabled = { ...quota, mode: "on" } as const;
  assert.equal(shouldRunFreeSurplusAudit(enabled), true);
  assert.equal(shouldRunFreeSurplusAudit({ ...enabled, emergency: true }), false);
  assert.equal(shouldRunFreeSurplusAudit({ ...enabled, metered: true }), false);
  assert.equal(shouldRunFreeSurplusAudit({ ...enabled, poolClass: "fast" }), false);
  assert.equal(shouldRunFreeSurplusAudit({ ...enabled, isExpiringQuota: false }), false);
  assert.equal(shouldRunFreeSurplusAudit({ ...enabled, remainingRatio: 0 }), false);
});

void test("LinUCB combines the ridge prediction and projected variance within bounds", () => {
  const input = {
    mean: [0.25, 0.5],
    covariance: [
      [0.25, 0],
      [0, 0.5],
    ],
    features: [1, 0],
    alpha: 1,
  };
  assert.equal(computeLinUcbScore(input), 0.75);
  assert.equal(computeLinUcbScore({ ...input, alpha: 10 }), 1);
  assert.throws(() => computeLinUcbScore({ ...input, alpha: NaN }), RangeError);
  assert.throws(() => computeLinUcbScore({ ...input, covariance: [[1]] }), RangeError);
  assert.throws(() => computeLinUcbScore({ ...input, features: [1, NaN] }), RangeError);
});

void test("LinUCB tolerates cancellation in a PSD nullspace", () => {
  assert.equal(
    computeLinUcbScore({
      mean: [0, 0],
      covariance: [
        [0.7 * 0.7, 0.7 * 0.3],
        [0.7 * 0.3, 0.3 * 0.3],
      ],
      features: [0.3, -0.7],
      alpha: 1,
    }),
    0,
  );
});

void test("LinUCB rejects a genuinely negative projected variance", () => {
  assert.throws(
    () =>
      computeLinUcbScore({
        mean: [0, 0],
        covariance: [
          [1, 2],
          [2, 1],
        ],
        features: [1, -1],
        alpha: 1,
      }),
    RangeError,
  );
});

void test("conformal escalation uses the calibrated cutoff and rejects invalid data", () => {
  const calibration = { threshold: 0.5, alpha: 0.1 };
  assert.equal(evaluateConformalEscalation({ ...calibration, score: 0.6 }), true);
  assert.equal(evaluateConformalEscalation({ ...calibration, score: 0.5 }), false);
  assert.throws(() => evaluateConformalEscalation({ ...calibration, score: NaN }), RangeError);
  assert.throws(
    () => evaluateConformalEscalation({ ...calibration, score: 0, alpha: 1 }),
    RangeError,
  );
});
