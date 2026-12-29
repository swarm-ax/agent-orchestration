// Autonomous TS integration tests for production CARB verdict acceptance & reconciliation
// (`verdict-reconcile.ts`, D-L5-hygiene-carb, 0 python3 calls). Covers all 4
// AcceptVerdictCarbIntegrationTests contracts from `tests/test_slice3b1_carb_hygiene.py`
// plus CARB chaining, divergence, and outcome integration.
import assert from "node:assert/strict";
import { test } from "node:test";

import { recordedVerdict } from "../commands/landing/cap-cycle.ts";
import {
  foldCap,
  type CapBinding,
  type CapFacts,
  type CapReservation,
  type CapSpendWitness,
} from "../commands/landing/entry-l4b.ts";
import { PyValueError } from "../commands/landing/forge/errors.ts";
import {
  checkDivergence,
  reviewOutcome,
  type ReviewOptions,
  type Row,
} from "../commands/review/entry.ts";
import {
  acceptCorrectedVerdict,
  evaluateCarbDecision,
  isNonblockingCorrectionOnly,
  reconcileAdjudicatedVerdict,
} from "./entry.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const FIX_HEAD = "c".repeat(40);

function boundFixCycle(): {
  facts: CapFacts;
  slot: Row;
  options: ReviewOptions & Row;
} {
  const witness: CapSpendWitness = {
    run: "spend-1",
    coordinates: { base: BASE, head: HEAD },
    patch: HEAD,
    target: BASE,
  };
  const active: CapReservation = {
    tag: "reservation",
    cycle: "cyc-1",
    coordinates: { base: BASE, head: FIX_HEAD },
    candidate: "FIX",
  };
  const binding: CapBinding = {
    tag: "binding",
    reservation: active,
    selection: "sel-1",
    worker: "w-1",
  };
  const folded = foldCap(witness, [
    {
      position: 0,
      receipt: "0",
      action: { tag: "intent", event: "RESERVE_NEW", evidence: active },
    },
    { position: 1, receipt: "1", action: { tag: "intent", event: "BIND", evidence: binding } },
  ]);
  assert.equal(folded.tag, "facts");
  const slot: Row = {
    cycle: "cyc-1",
    base: BASE,
    head: FIX_HEAD,
    selection: "sel-1",
    worker_run: "w-1",
    cap_v1: 1,
  };
  const options: ReviewOptions & Row = {
    max_rounds: 3,
    stop_on_regression: true,
    after_cap_blocking: ["security"],
    after_cap_nonblocking: ["follow-up", "accepted-risk"],
    block_followups_before_cap: false,
  };
  return { facts: folded, slot, options };
}

void test("nonblocking corrected verdict resolves to land and landed_review", () => {
  const { facts, slot, options } = boundFixCycle();
  const row: Record<string, unknown> = {
    run_id: "w-1",
    base: BASE,
    head: FIX_HEAD,
    cap_cycle: "cyc-1",
    cap_selection: "sel-1",
    result: "findings",
    finding_classes: { "follow-up": 1 },
    cap_decision: "land",
  };
  assert.equal(isNonblockingCorrectionOnly(row, options), true);
  const nextFacts = acceptCorrectedVerdict(facts, row, options);
  assert.equal(row.cap_decision, "land");
  assert.equal(row.carb_state, "landed_review");
  assert.equal(nextFacts.phase, "RECORDED");
  assert.equal(nextFacts.verdict?.clean, true);
  assert.equal(recordedVerdict([row], { facts, slot }, options, "close"), row);
});

void test("blocking corrected verdict closes and redesigns with redesign_required", () => {
  const { facts, slot, options } = boundFixCycle();
  const row: Record<string, unknown> = {
    run_id: "w-1",
    base: BASE,
    head: FIX_HEAD,
    cap_cycle: "cyc-1",
    cap_selection: "sel-1",
    result: "findings",
    finding_classes: { security: 1 },
    cap_decision: "land",
  };
  assert.equal(isNonblockingCorrectionOnly(row, options), false);
  assert.throws(
    () => recordedVerdict([row], { facts, slot }, options, "run --close-and-redesign"),
    PyValueError,
  );
  const nextFacts = acceptCorrectedVerdict(facts, row, options);
  assert.equal(row.cap_decision, "close-and-redesign");
  assert.equal(row.carb_state, "redesign_required");
  assert.equal(nextFacts.phase, "RECORDED");
  assert.equal(nextFacts.verdict?.clean, false);
  assert.equal(recordedVerdict([row], { facts, slot }, options, "close"), row);
  assert.equal(reviewOutcome(row, 3, options), "redesign");
});

void test("clean verdict with disallowed accepted-risk matches redesign_required carb_state", () => {
  const { facts, slot, options } = boundFixCycle();
  const strictOptions: ReviewOptions & Row = { ...options, after_cap_nonblocking: ["follow-up"] };
  const row: Record<string, unknown> = {
    run_id: "w-1",
    base: BASE,
    head: FIX_HEAD,
    cap_cycle: "cyc-1",
    cap_selection: "sel-1",
    result: "clean",
    finding_classes: { "accepted-risk": 1 },
    cap_decision: "land",
  };
  assert.equal(isNonblockingCorrectionOnly(row, strictOptions), false);
  assert.throws(
    () => recordedVerdict([row], { facts, slot }, strictOptions, "run --close-and-redesign"),
    PyValueError,
  );
  const nextFacts = acceptCorrectedVerdict(facts, row, strictOptions);
  assert.equal(row.cap_decision, "close-and-redesign");
  assert.equal(row.carb_state, "redesign_required");
  assert.equal(nextFacts.verdict?.clean, false);
});

void test("reconcile adjudicated verdict updates cap_decision and carb_state when nonblocking", () => {
  const options: ReviewOptions & Row = {
    max_rounds: 3,
    stop_on_regression: true,
    after_cap_blocking: ["security"],
    after_cap_nonblocking: ["follow-up"],
  };
  const row: Record<string, unknown> = {
    cap_cycle: "cyc-1",
    cap_decision: "close-and-redesign",
    carb_state: "redesign_required",
    result: "findings",
    finding_classes: { "follow-up": 1 },
  };
  assert.equal(reconcileAdjudicatedVerdict(row, options, null), true);
  assert.equal(row.cap_decision, "land");
  assert.equal(row.carb_state, "landed_review");

  // Does not reconcile if a blocking class remains or a prior row already existed.
  const stillBlocking: Record<string, unknown> = {
    cap_cycle: "cyc-1",
    cap_decision: "close-and-redesign",
    carb_state: "redesign_required",
    result: "findings",
    finding_classes: { security: 1 },
  };
  assert.equal(reconcileAdjudicatedVerdict(stillBlocking, options, null), false);
  assert.equal(stillBlocking.cap_decision, "close-and-redesign");
  assert.equal(stillBlocking.carb_state, "redesign_required");

  const withPrev: Record<string, unknown> = {
    cap_cycle: "cyc-1",
    cap_decision: "close-and-redesign",
    carb_state: "redesign_required",
    result: "findings",
    finding_classes: { "follow-up": 1 },
  };
  assert.equal(reconcileAdjudicatedVerdict(withPrev, options, { run_id: "r0" }), false);
  assert.equal(withPrev.cap_decision, "close-and-redesign");
  assert.equal(withPrev.carb_state, "redesign_required");
});

void test("evaluateCarbDecision chains surgical_bound clean/nonblocking to landed_review and rejects unbound accept", () => {
  const chained = evaluateCarbDecision({
    state: "surgical_bound",
    round: 3,
    maxRounds: 3,
    verdict: "findings",
    isDelta: false,
    hardBlocking: 0,
    followUpOrAccepted: 2,
    resolvedBlocking: 0,
    newBlocking: 0,
    consecutiveDivergingRounds: 0,
    designGap: false,
    surgicalSlotsRemaining: 0,
  });
  assert.equal(chained.action, "land");
  assert.equal(chained.nextState, "landed_review");
  assert.deepEqual(chained.resolutionChain, ["surgical_bound", "final_pending", "landed_review"]);

  const unbound = foldCap(
    { run: "spend-1", coordinates: { base: BASE, head: HEAD }, patch: HEAD, target: BASE },
    [],
  );
  assert.equal(unbound.tag, "facts");
  assert.throws(
    () =>
      acceptCorrectedVerdict(unbound, { run_id: "w-1", result: "clean", cap_decision: "land" }, {}),
    PyValueError,
  );
});

void test("CARB divergence circuit-breaker integrates with reviewOutcome", () => {
  const options: ReviewOptions & Row = {
    max_rounds: 4,
    stop_on_regression: true,
    after_cap_blocking: ["security"],
  };
  const earlier: Row[] = [
    { run_id: "r1", patch_id: "p1", result: "findings", finding_classes: { security: 1 } },
    { run_id: "r2", patch_id: "p2", result: "findings", finding_classes: { security: 2 } },
  ];
  const incoming: Row = {
    run_id: "r3",
    patch_id: "p3",
    result: "findings",
    finding_classes: { security: 2 },
  };
  const div = checkDivergence(incoming, earlier, options);
  assert.deepEqual(div, { carb_decision: "redesign-required", carb_state: "redesign_required" });
  assert.equal(reviewOutcome({ ...incoming, ...div }, 3, options), "redesign");
});
