// The land-check input rows of cases.md (L0.1, L1.1-L1.4) with their exact Python texts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fingerprint, oneCall, preflightArgumentsStop, queueConfirmationStop } from "./entry.ts";
import type { LandArgs } from "./entry.ts";

const SHA = "a".repeat(40);
const LEDGER = "/ledger.jsonl";
const base: LandArgs = { ref: "PR-1", risk: "low", repo: "/work", _repo_spelling: "." };

void test("L0.1 resumes only an executable-adapter merge receipt at a full head", () => {
  const resume = { ...base, queue_confirmation: "pending", receipt: "r.json", operation: "merge" };
  assert.equal(queueConfirmationStop({ ...resume, adapter: "./adapter", head: SHA }), undefined);
  assert.equal(queueConfirmationStop({ ...base, queue_confirmation: null }), undefined);
  // `a.status or a.plan` holds by truthiness, so any nonempty value refuses the confirmation.
  const flips = [
    { adapter: "github" },
    { adapter: null },
    { head: "abc" },
    { plan: true },
    { plan: "x" },
    { status: "x" },
  ];
  for (const flip of flips)
    assert.deepEqual(
      queueConfirmationStop({ ...resume, adapter: "./adapter", head: SHA, ...flip }),
      {
        rc: 3,
        action:
          "hold landing; use --queue-confirmation with --adapter EXECUTABLE --receipt FILE --operation merge --head FULL_SHA as printed by queue recovery",
        recorded: null,
        lastReason: null,
      },
    );
});

void test("L1.1-L1.4 hold in _landing_inputs order", () => {
  const reasons = (a: LandArgs, directory = true) => {
    const held = preflightArgumentsStop(a, LEDGER, directory);
    return held && [held.recorded, held.action, held.recovery];
  };
  assert.deepEqual(reasons({ ...base, entry: "e1" }, false), [
    "followup-arguments",
    "hold landing; use --entry with --clear-followup",
    undefined,
  ]);
  const clear = { ...base, operation: "merge", clear_followup: "issue-1", entry: "e1" };
  assert.deepEqual(reasons(clear), [
    "followup-arguments",
    "hold landing; clear the follow-up in a separate preflight",
    "orch.py land-check --clear-followup issue-1 --entry e1 --ref PR-1 --risk low --repo .",
  ]);
  const digest = fingerprint("github.com/o/r#1");
  assert.equal(
    reasons({ ...clear, adapter: "./adapter", target: "github.com/o/r#1" })?.[2],
    "orch.py land-check --clear-followup issue-1 --entry e1 --ref 'github.com/o/r#1' --write-receipt " +
      `${LEDGER}.landing-${digest}.receipt.json --risk low --repo . --adapter ./adapter --target 'github.com/o/r#1'`,
  );
  assert.equal(
    reasons({ ...clear, forge_state: "s.json", target: null })?.[2],
    "orch.py land-check --plan --ref PR-1 --risk low --repo .",
  );
  assert.deepEqual(reasons({ ...base, operation: "queue", clear_followup: "" }), [
    "followup-arguments",
    "hold landing; clear a stale follow-up during preflight before consuming a receipt",
    undefined,
  ]);
  assert.deepEqual(reasons(base, false), [
    "checkout-unreadable",
    "hold landing; pass a readable checkout with --repo-dir",
    undefined,
  ]);
  assert.equal(reasons(base), undefined);
});

void test("_one_call: an empty receipt list is no receipt flag", () => {
  assert.equal(oneCall({ operation: "merge", receipt: [] }), true);
  assert.equal(oneCall({ operation: "merge", write_receipt: [] }), true);
  assert.equal(oneCall({ operation: "merge", receipt: ["r"] }), false);
  assert.equal(oneCall({ operation: "queue", receipt: [] }), false);
});
