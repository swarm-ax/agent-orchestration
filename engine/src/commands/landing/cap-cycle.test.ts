// Autonomous unit tests for post-cap correction nonblocking verdict validation (`cap-cycle.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { recordedVerdict } from "./cap-cycle.ts";
import { replayReservations } from "./cap-reservations.ts";
import { PyValueError } from "./forge/errors.ts";

const BASE = "a".repeat(40);
const ORIGINAL_HEAD = "b".repeat(40);
const FIX_HEAD = "c".repeat(40);
const CLOSE = "run review-round --cap --close-and-redesign";

const BLOCKING_CLASSES = [
  "regression-vs-base",
  "security",
  "data-loss",
  "false-pass",
  "hang",
  "ci-fail",
  "other",
] as const;

function boundCorrectionCycle() {
  const spend = { run_id: "spend-1", base: BASE, head: ORIGINAL_HEAD };
  const snapshots = [
    {
      decision: "final-review",
      cap_v1: 1,
      cycle: "cycle-1",
      spend_run: "spend-1",
      candidate: "FIX",
      fix_origin: [BASE, FIX_HEAD],
      base: BASE,
      head: FIX_HEAD,
      worker_run: "final-1",
      selection: "sel-1",
    },
  ];
  return replayReservations(snapshots, spend, () => true);
}

function checkVerdict(row: Record<string, unknown>, options: Record<string, unknown>) {
  const replayed = boundCorrectionCycle();
  const verdict = {
    run_id: "final-1",
    base: BASE,
    head: FIX_HEAD,
    cap_decision: "land",
    cap_cycle: "cycle-1",
    cap_selection: "sel-1",
    ...row,
  };
  return recordedVerdict([verdict], replayed, options, CLOSE);
}

void test("nonblocking correction allows clean and configured non-blocking findings", () => {
  const options = { after_cap_nonblocking: ["follow-up", "accepted-risk"] };
  const allowed: Record<string, unknown>[] = [
    { result: "clean" },
    { result: "clean", finding_classes: { "follow-up": 1 } },
    { result: "findings", finding_classes: { "follow-up": 1 } },
    { result: "findings", finding_classes: { "accepted-risk": 1 } },
    { result: "findings", finding_classes: { "follow-up": 1, "accepted-risk": 2 } },
  ];
  for (const row of allowed) {
    const accepted = checkVerdict(row, options);
    assert.equal(accepted?.run_id, "final-1", JSON.stringify(row));
  }
});

void test("nonblocking correction rejects blocking, unclassified, wrong verdict, and unexecuted", () => {
  const options = { after_cap_nonblocking: ["follow-up", "accepted-risk"] };
  const rejected: Record<string, unknown>[] = [
    { result: "clean", finding_classes: { security: 1 } },
    { result: "findings" },
    { result: "findings", finding_classes: {} },
    { result: "findings", finding_classes: { "follow-up": 1, security: 1 } },
    { result: "findings", finding_classes: { "follow-up": 1 }, unexecuted: ["tests"] },
    { result: "clean", unexecuted: ["lint"] },
    { result: "regression", finding_classes: { "follow-up": 1 } },
    { result: "design-gap", finding_classes: { "follow-up": 1 } },
    ...BLOCKING_CLASSES.map((kind) => ({
      result: "findings",
      finding_classes: { [kind]: 1 },
    })),
  ];
  for (const row of rejected) {
    assert.throws(
      () => checkVerdict(row, options),
      (err: unknown) =>
        err instanceof PyValueError && err.message === `corrected review has findings; ${CLOSE}`,
      JSON.stringify(row),
    );
  }
});

void test("nonblocking correction respects configured after_cap_nonblocking", () => {
  const onlyFollowup = { after_cap_nonblocking: ["follow-up"] };
  const accepted = checkVerdict(
    { result: "findings", finding_classes: { "follow-up": 1 } },
    onlyFollowup,
  );
  assert.equal(accepted?.run_id, "final-1");
  assert.throws(
    () =>
      checkVerdict({ result: "findings", finding_classes: { "accepted-risk": 1 } }, onlyFollowup),
    (err: unknown) =>
      err instanceof PyValueError && err.message === `corrected review has findings; ${CLOSE}`,
  );
});
