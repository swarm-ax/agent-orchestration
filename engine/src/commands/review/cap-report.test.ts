// The cap report and the report inputs where the differential corpus does not reach: falsy values
// Python reads as absent, the 200-point clip, the receipt's preserved files, the escalation restart,
// one run recorded twice, and the identity router's answer over the plain scope match.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  UNKNOWN_RUNG,
  capRebaseReceipt,
  findingTotal,
  reportCapDecision,
  reportRecordedCap,
  selectedRung,
} from "./entry.ts";
import type { CapDecision, InputHooks, Positioned, Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const [A, B] = ["a".repeat(40), "b".repeat(40)];
const OPTIONS = {
  max_rounds: 3,
  stop_on_regression: true,
  after_cap_blocking: [],
  after_cap_nonblocking: ["follow-up", "accepted-risk"],
  on_cap: "final-review",
};
const ARGS = { self_review: false, run_id: "r1", repo_dir: "/w", repo: null };
const RANGE = `--base ${A} --head ${B}`;

function cap(changes: Partial<CapDecision> = {}): string[] {
  const lines: string[] = [];
  const decision = { decision: "final-review", base: A, head: B };
  const input = { a: ARGS, root: "/w", repo: "x", ref: "main", decision, final: {}, rounds: [] };
  reportCapDecision({ ...input, options: OPTIONS, ...changes }, (line) => lines.push(line));
  return lines;
}

void test("a land receipt needs a range-diff scope or full_rebase True itself", () => {
  assert.equal(capRebaseReceipt({ cap_decision: "land", full_rebase: true }), true);
  assert.equal(capRebaseReceipt({ cap_decision: "land", scope: "range-diff" }), true);
  assert.equal(capRebaseReceipt({ cap_decision: "land", full_rebase: 1 }), false);
  assert.equal(capRebaseReceipt({ cap_decision: "ask", scope: "range-diff" }), false);
});

void test("land: a truthy red_ci retries the checks, and empty finding classes read as none", () => {
  const final = { cap_decision: "land", base: A, head: B, red_ci: "yes", finding_classes: [] };
  assert.deepEqual(cap({ final }), [
    "review cap: main: land",
    `action: rerun the failing checks on ${B}, then run orch.py land-check --repo /w --repo-name x ` +
      `--ref main ${RANGE} --risk "$REVIEW_RISK" and follow its landing action`,
  ]);
});

void test("an empty cap decision on the final row falls back to the recorded decision", () => {
  const decision = { decision: "land" };
  const final = { cap_decision: "", base: A, head: B };
  assert.equal(cap({ decision, final })[0], "review cap: main: land");
});

void test("redesign: 200 code points print whole, the receipt keeps only assets and ledger", () => {
  const a = { ...ARGS, assets: "/c/a.yaml", catalog: "/c/catalog.yaml", ledger: "/c/l.jsonl" };
  const rounds = [
    { run_id: "r1", report: "x".repeat(200) },
    { run_id: "r2", report: "y".repeat(201) },
  ];
  assert.deepEqual(cap({ a, decision: { decision: "close-and-redesign" }, rounds }), [
    "review cap: main: close-and-redesign",
    "redesign evidence for main:",
    "  r1 | " + "x".repeat(200),
    "  r2 | " + "y".repeat(199) + "…",
    "action: close or park the PR, keep the base behavior, and file a redesign issue with the round " +
      "evidence; then run orch.py log --event friction --repo x --ref main --run-id r2 --assets " +
      '/c/a.yaml --ledger /c/l.jsonl --note "redesign: $REDESIGN_REF"',
  ]);
});

void test("redesign: evidence that is not a list defers", () => {
  const rounds = [{ run_id: "r1", evidence: 5 }];
  assert.throws(() => cap({ decision: { decision: "close-and-redesign" }, rounds }), Defer);
});

void test("final review: an empty worker run selects a reviewer instead of recording the review", () => {
  const decision = { decision: "final-review", base: A, head: B, worker_run: "" };
  assert.equal(
    cap({ decision }).at(-1),
    "action: run orch.py select --final-review --role reviewer --ref main --repo x --repo-dir /w " +
      '--run-id auto --implementer "$IMPLEMENTER" --available "$AVAILABLE_MODELS" --complexity ' +
      '"$TASK_COMPLEXITY" --risk "$REVIEW_RISK"',
  );
});

void test("a recorded row with an empty or null cap decision leaves the report to its round", () => {
  for (const decided of ["", null]) {
    const lines: string[] = [];
    const recorded = { run_id: "r1", result: "clean", cap_decision: decided };
    const snapshot = { rounds: [], decision: {}, final: {} };
    const input = { a: ARGS, root: "/w", repo: "x", ref: "main", n: 2, recorded, snapshot };
    const result = reportRecordedCap(
      { ...input, options: OPTIONS, bundle: () => undefined },
      (line) => lines.push(line),
    );
    assert.deepEqual([result, lines], [{ number: 1, handled: false }, []]);
  }
});

const SCOPE = { repo: "x", ref: "main", implementer: "m1", aliases: new Map<string, string>() };
const round = (run: string, classes: unknown): Row => ({
  event: "review-round",
  repo: "x",
  ref: "main",
  run_id: run,
  implementer: "m1",
  result: "findings",
  finding_classes: classes,
});
const ESCALATE: Row = { event: "escalate", repo: "x", ref: "main", run_id: "e1" };

function hooks(rows: readonly Row[], match = true): InputHooks & { readonly reads: number[] } {
  const reads: number[] = [];
  return {
    reads,
    entries: () => (reads.push(1), rows.map((row, at): Positioned<number> => [at, row])),
    shadowMatch: (_row, admitted) => match && admitted,
    redesignRounds: () => [],
  };
}

void test("finding total: no repo reads nothing, and empty finding classes count none", () => {
  const empty = hooks([round("r1", { security: 2 })]);
  assert.equal(findingTotal({ ...SCOPE, repo: "" }, undefined, empty), 0);
  assert.deepEqual(empty.reads, []);
  assert.equal(findingTotal(SCOPE, undefined, hooks([round("r1", [])])), 0);
});

void test("finding total: counting restarts after the last implementer escalation", () => {
  const once = [round("r1", { security: 2 }), ESCALATE, round("r2", { security: 1 })];
  assert.equal(findingTotal(SCOPE, undefined, hooks(once)), 1);
  const twice = [...once, ESCALATE, round("r3", { "regression-vs-base": 4 })];
  assert.equal(findingTotal(SCOPE, undefined, hooks(twice)), 4);
});

void test("finding total: a run recorded twice counts its last row once", () => {
  const rows = [round("r1", { security: 2 }), round("r1", { security: 3 })];
  assert.equal(findingTotal(SCOPE, undefined, hooks(rows)), 3);
});

void test("finding total: an unkeyed pending row takes the position after the last entry", () => {
  const pending = round("bad id", { security: 1 });
  assert.equal(findingTotal(SCOPE, pending, hooks([round("bad id", { security: 2 })])), 3);
});

void test("finding total: a sum past 2**53 defers, since Python adds its ints exactly", () => {
  const half = 2 ** 52;
  const exact = [round("r1", { security: half }), round("r2", { security: half - 1 })];
  assert.equal(findingTotal(SCOPE, undefined, hooks(exact)), 2 ** 53 - 1);
  const past = [round("r1", { security: half }), round("r2", { security: half })];
  assert.throws(() => findingTotal(SCOPE, undefined, hooks(past)), Defer);
  const pending = round("r3", { "data-loss": 1 });
  assert.throws(() => findingTotal(SCOPE, pending, hooks(exact)), Defer);
});

void test("selected rung: a slash rung names its model, and the router's answer decides", () => {
  const select = { event: "select", repo: "x", ref: "main", effective: "p/m1 @ low" };
  assert.equal(selectedRung(SCOPE, hooks([select])), "p/m1 @ low");
  assert.equal(selectedRung(SCOPE, hooks([select], false)), UNKNOWN_RUNG);
});

void test("selected rung: an empty effective rung falls back to the requested one", () => {
  const select = { event: "select", repo: "x", ref: "main", effective: "", requested: "p:m1@low" };
  assert.equal(selectedRung(SCOPE, hooks([select])), "p:m1@low");
});
