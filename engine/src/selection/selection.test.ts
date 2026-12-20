import assert from "node:assert/strict";
import { test } from "node:test";

import vectors from "../../contracts/selection-math-v1.json" with { type: "json" };
import {
  buildShadowAuditPrompt,
  computePairScore,
  evaluateDeltaRotation,
  evaluateOrchestratorAbuse,
  formatReviewerCalibrationTable,
  parseShadowAuditResult,
  rankReviewerCandidates,
  shouldSampleShadowAudit,
  updateAbuseEProcess,
  type DeltaRotationInput,
  type DeltaRotationReason,
  type SelectionStratum,
} from "./entry.ts";

const reviewer = { complementarityScore: 10, hardDefectRecall: 0.2 };

void test("PairScore matches EB golden values and shrinks low samples", () => {
  const strata: Partial<Record<string, SelectionStratum>> = {
    low_n_delta: "std:delta",
    high_risk_accurate: "high:full",
    sustained_overstrict_delta: "high:delta",
    severely_overstrict_delta: "std:delta",
  };
  const penalties = new Map<string, number>();
  for (const { id, input, expected } of vectors.reviewer_overseverity_eb.cases) {
    const stratum = strata[id];
    if (stratum === undefined) continue;
    assert.ok(input.pr_summaries);
    const calibration = {
      effPrWeight: expected.n_eff,
      overseverityNum: input.pr_summaries.reduce((sum, pr) => sum + pr.zBar * pr.weight, 0),
    };
    const score = computePairScore({ ...reviewer, calibration }, stratum, input);
    assert.ok(Math.abs(score.osiHat - expected.osi_hat) < 1e-12);
    assert.equal(score.pairScore, reviewer.complementarityScore - score.osiPenalty);
    penalties.set(id, score.osiPenalty);
  }
  assert.deepEqual(
    [...penalties.values()].map((value) => Number(value.toFixed(6))),
    [0.272727, 0, 0.6, 0.892857],
  );
});

void test("PairScore uses configured priors and caps large delta adjustments", () => {
  assert.equal(computePairScore(reviewer, "std:full").osiPenalty, 0);
  const candidate = { ...reviewer, calibration: { effPrWeight: 12, overseverityNum: 12 } };
  const config = { mu0: 0.25, kappa0: 4 };
  assert.equal(computePairScore(candidate, "std:full", config).osiPenalty, 0.5625);
  assert.equal(computePairScore(candidate, "std:delta", config).osiPenalty, 1.40625);
  assert.equal(
    computePairScore(candidate, "std:delta", { lambda: { "std:delta": 100 } }).osiPenalty,
    2.5,
  );
});

void test("ranking protects eligibility, independence and baseline comparisons with passive reviewers", () => {
  const base = { ...reviewer, stage: 2, tierEligible: true };
  const candidates = [
    { ...base, id: "passive", hardDefectRecall: 0, complementarityScore: 9.9 },
    { ...base, id: "eligible-stage-3", stage: 3, complementarityScore: 200 },
    { ...base, id: "ineligible", stage: 1, tierEligible: false, complementarityScore: 500 },
    { ...base, id: "active-strict", calibration: { effPrWeight: 20, overseverityNum: 20 } },
    { ...base, id: "active-neutral", complementarityScore: 9.95, hardDefectRecall: 0.05 },
    { ...base, id: "eligible-stage-1", stage: 1, complementarityScore: 1 },
  ];
  const ranked = rankReviewerCandidates(candidates, "std:delta");
  assert.deepEqual(
    ranked.map(({ id }) => id),
    [
      "eligible-stage-1",
      "active-neutral",
      "active-strict",
      "passive",
      "eligible-stage-3",
      "ineligible",
    ],
  );
  const strict = ranked.find(({ id }) => id === "active-strict");
  const passive = ranked.find(({ id }) => id === "passive");
  assert.ok(strict && passive);
  assert.ok(strict.pairScore < passive.pairScore);
  assert.equal(passive.passiveReviewerPenaltyExcluded, true);
  assert.equal(passive.osiPenalty, 0);
});

void test("delta rotation requires all four warm-context invariants", () => {
  const ready = {
    effPrWeight: 8,
    l90Osi: 0.36,
    contrivedBlockOnCurrentPr: true,
    alternativeAvailable: true,
    currentStage: 2,
    alternativeStage: 2,
    alternativeHardRecall: 0.2,
    fleetMeanHardRecall: 0.2,
    alternativeQuotaCritical: false,
  };
  const failures: [Partial<DeltaRotationInput>, DeltaRotationReason][] = [
    [{ effPrWeight: 7.99 }, "insufficient-overseverity-evidence"],
    [{ l90Osi: 0.35 }, "insufficient-overseverity-evidence"],
    [{ contrivedBlockOnCurrentPr: false }, "no-contrived-block-on-current-pr"],
    [{ alternativeAvailable: false }, "no-equivalent-alternative"],
    [{ alternativeStage: 3 }, "no-equivalent-alternative"],
    [{ alternativeHardRecall: 0.19 }, "no-equivalent-alternative"],
    [{ alternativeQuotaCritical: true }, "alternative-quota-not-clear"],
  ];
  assert.deepEqual(evaluateDeltaRotation(ready), { action: "rotate", reasons: [] });
  for (const [patch, reason] of failures) {
    assert.deepEqual(evaluateDeltaRotation({ ...ready, ...patch }), {
      action: "keep-warm",
      reasons: [reason],
    });
  }
  assert.deepEqual(
    evaluateDeltaRotation({
      ...ready,
      effPrWeight: Infinity,
      contrivedBlockOnCurrentPr: false,
      alternativeAvailable: false,
      alternativeQuotaCritical: true,
    }).reasons,
    [
      "insufficient-overseverity-evidence",
      "no-contrived-block-on-current-pr",
      "no-equivalent-alternative",
      "alternative-quota-not-clear",
    ],
  );
});

void test("shadow sampling uses a stable SHA-256 cutoff and skips soft findings", () => {
  const known = { adjudicationId: "abc", tier: "hard" as const };
  assert.equal(shouldSampleShadowAudit({ ...known, sampleRate: 0.72 }), false);
  assert.equal(shouldSampleShadowAudit({ ...known, sampleRate: 0.74 }), true);
  assert.equal(shouldSampleShadowAudit({ ...known, sampleRate: 0 }), false);
  assert.equal(
    shouldSampleShadowAudit({ ...known, sampleRate: 1, tier: "soft", abuseReactionActive: true }),
    false,
  );
  let normal = 0;
  let boosted = 0;
  for (let index = 0; index < 4000; index++) {
    const input = { ...known, adjudicationId: `audit-${index}` };
    const sampled = shouldSampleShadowAudit(input);
    const sampledBoosted = shouldSampleShadowAudit({ ...input, abuseReactionActive: true });
    assert.ok(!sampled || sampledBoosted);
    normal += Number(sampled);
    boosted += Number(sampledBoosted);
  }
  assert.ok(Math.abs(normal / 4000 - 0.15) < 0.02);
  assert.ok(Math.abs(boosted / 4000 - 0.5) < 0.02);
});

void test("shadow prompt contains only bounded, well-formed evidence", () => {
  const input = {
    findingParagraph: "The write overwrites existing data.",
    evidenceRef: "store.ts:101",
    adjudicationNote: "The early return prevents the write.",
    sourceLines: Array.from({ length: 201 }, (_, index) => `line ${index + 1}`),
    evidenceLine: 101,
  };
  const prompt = buildShadowAuditPrompt(input);
  assert.ok(prompt.includes(input.findingParagraph));
  assert.ok(prompt.includes(input.evidenceRef));
  assert.ok(prompt.includes(input.adjudicationNote));
  assert.ok(prompt.includes("line 61\\n"));
  assert.ok(prompt.includes('line 141"'));
  assert.ok(!prompt.includes("line 60\\n"));
  assert.ok(!prompt.includes("line 142"));
  const long = '🙂"\\\u0000\ud800'.repeat(3000);
  const oversized = buildShadowAuditPrompt({
    ...input,
    findingParagraph: long,
    evidenceRef: long,
    adjudicationNote: long,
    sourceLines: ["", long, "focus", long],
    evidenceLine: 3,
  });
  assert.ok(oversized.includes("focus"));
  assert.ok(oversized.isWellFormed());
  assert.ok(!oversized.includes("\\u0000"));
  assert.ok(Buffer.byteLength(oversized) < 5000);
});

void test("shadow audit output fails closed on malformed or unexpected JSON", () => {
  const result = { verdict: "overturned", severity: "P1", why: "Existing data can be lost." };
  assert.deepEqual(parseShadowAuditResult(JSON.stringify(result)), result);
  for (const raw of [
    "{",
    "null",
    "[]",
    JSON.stringify({ ...result, verdict: "unclear" }),
    JSON.stringify({ ...result, severity: "P0" }),
    JSON.stringify({ ...result, why: undefined }),
    JSON.stringify({ ...result, why: " " }),
    JSON.stringify({ ...result, why: 1 }),
    JSON.stringify({ ...result, extra: true }),
  ])
    assert.equal(parseShadowAuditResult(raw), null);
});

void test("abuse reaction changes at the threshold and updates are bounded", () => {
  assert.deepEqual(evaluateOrchestratorAbuse({ eProcessAbuse: 9.99 }), {
    flagged: false,
    sampleRate: 0.15,
    maxHardAdjudications: 2,
    alert: false,
  });
  assert.deepEqual(evaluateOrchestratorAbuse({ eProcessAbuse: 10 }), {
    flagged: true,
    sampleRate: 0.5,
    maxHardAdjudications: 0,
    alert: true,
  });
  assert.ok(updateAbuseEProcess(1, "upheld") < 1);
  const miss = updateAbuseEProcess(1, "overturned");
  assert.equal(updateAbuseEProcess(1, "confirmed_miss"), miss);
  assert.ok(updateAbuseEProcess(miss, "overturned") >= 10);
  assert.equal(updateAbuseEProcess(Number.MAX_VALUE, "overturned"), Number.MAX_VALUE);
  let current = 1;
  for (let step = 0; step < 2000; step++) current = updateAbuseEProcess(current, "upheld");
  assert.equal(current, 0);
});

void test("abuse e-process separates honest and rubber-stamping adjudicators in seeded trials", () => {
  let seed = 0x7158a36f;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const trials = 1000;
  const crossingRate = (missRate: number) => {
    let crossings = 0;
    for (let trial = 0; trial < trials; trial++) {
      let current = 1;
      for (let audit = 0; audit < 60; audit++) {
        current = updateAbuseEProcess(current, random() < missRate ? "overturned" : "upheld");
        if (current >= 10) {
          crossings++;
          break;
        }
      }
    }
    return crossings / trials;
  };
  const honest = crossingRate(0.04);
  const rubberStamper = crossingRate(0.5);
  assert.ok(honest <= 0.05, `False positives: ${honest}`);
  assert.ok(rubberStamper >= 0.9, `Detection: ${rubberStamper}`);
});

void test("reviewer calibration table keeps each row on one line", () => {
  const table = formatReviewerCalibrationTable([
    {
      modelId: "model\r\nname",
      stratumKey: "std:delta\n|",
      snapshotEpoch: "unused",
      effPrWeight: 3,
      overseverityNum: 1.1,
      confirmedHardNum: 2,
      otherBlockNum: 3,
      eProcessValue: 1,
      lastEventMs: 100,
    },
  ]);
  assert.equal(table.split("\n").length, 2);
  assert.ok(table.endsWith("model  name | std:delta \\| | 3.00 | 1.10 | 2.00 | 3.00"));
});
