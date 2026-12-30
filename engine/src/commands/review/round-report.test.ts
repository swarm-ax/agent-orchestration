// The round report's B3 cases (cases.md): the action after each outcome, the gate call and where the
// advisories print, the escalation suffix, and where the port defers or raises like Python.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  LAST_FIX_ROUND,
  PythonRaises,
  capAction,
  escalateStep,
  followupDisposition,
  projectedTotals,
  reportReviewRound,
} from "./entry.ts";
import type { RoundPort, RoundReport, Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const [A, B] = ["a".repeat(40), "b".repeat(40)];
const OPTIONS = {
  max_rounds: 3,
  stop_on_regression: true,
  after_cap_blocking: [],
  after_cap_nonblocking: ["follow-up", "accepted-risk"],
  on_cap: "final-review",
};
const RECORDED = {
  run_id: "r1",
  repo: "x",
  ref: "main",
  base: A,
  head: B,
  dirty: false,
  result: "clean",
  family: "openai",
  author_family: "anthropic",
  model: "m2",
  implementer: "m1",
};

function input(changes: Partial<RoundReport> = {}, recorded: Row = {}): RoundReport {
  return {
    a: { self_review: false, run_id: "r1", repo_dir: "/w", repo: null },
    selfLimit: 2,
    ref: "main",
    n: 1,
    recorded: { ...RECORDED, ...recorded },
    options: OPTIONS,
    row: { k: 1 },
    total: 0,
    rung: "<provider:model@effort>",
    threshold: 3,
    ci: { lines: [], failed: [], fixes: [] },
    counterexample: false,
    assets: new Map(),
    ...changes,
  };
}

function report(changes: Partial<RoundReport> = {}, recorded: Row = {}) {
  const events: unknown[][] = [];
  const port: RoundPort = {
    print: (line) => events.push(["print", line]),
    hold: (reason) => events.push(["hold", reason]),
    passed: (_inputs, manual) => events.push(["passed", manual ?? null]),
    fixRetry: () => "<retry>",
    observe: (allow) => events.push(["observe", allow]),
  };
  const rc = reportReviewRound(input(changes, recorded), port);
  const lines = events.filter(([kind]) => kind === "print").map(([, line]) => line as string);
  const action = lines.find((line) => line.startsWith("action: "))?.slice(8);
  return { rc, events, lines, action, gate: events.filter(([kind]) => kind !== "print") };
}

const CAP = "orch.py review-round --cap --ref main --repo-name x --repo-dir /w";
const LAND = "orch.py land-check --ref main --repo-name x --repo /w";

void test("B3.1: a clean candidate tree holds dirty-range and commits the reviewed tree", () => {
  const { action, gate } = report({}, { candidate_sha256: "e".repeat(64) });
  assert.deepEqual(gate, [
    ["observe", true],
    ["hold", "dirty-range"],
  ]);
  assert.equal(
    action,
    `(cd /w && test "$(git write-tree)" = ${B} && git commit) && orch.py land-check --ref main ` +
      '--repo /w --risk "$REVIEW_RISK"',
  );
  const blank = report(
    { a: { run_id: "r1", repo_dir: "/w", repo: "" } },
    {
      candidate_sha256: "e".repeat(64),
    },
  );
  assert.equal(blank.action, action);
  const bare = report(
    { a: { self_review: false, run_id: "r1", repo_dir: "", repo: "o/x" } },
    {
      candidate_sha256: "e".repeat(64),
    },
  );
  assert.equal(
    bare.action,
    `(cd . && test "$(git write-tree)" = ${B} && git commit) && orch.py land-check --ref main ` +
      '--repo . --repo-name o/x --risk "$REVIEW_RISK"',
  );
});

void test("B3.2: at the cap a blocking or red round holds and runs the cap", () => {
  const blocked = report({ n: 3 }, { result: "findings", finding_classes: { security: 1 } });
  assert.deepEqual(blocked.gate, [
    ["observe", false],
    ["hold", "redesign"],
  ]);
  assert.equal(blocked.action, `run ${CAP}`);
  const asked = report({ n: 3, options: { ...OPTIONS, on_cap: "ask" } }, { dirty: true });
  assert.deepEqual(asked.gate, [
    ["observe", true],
    ["hold", "dirty-range"],
  ]);
  assert.equal(asked.action, `run ${CAP}, then report it to the user with the evidence`);
  const red = report({ n: 3, ci: { lines: [], failed: ["lint"], fixes: [] } });
  assert.deepEqual(red.gate, [
    ["observe", true],
    ["hold", "ci-failed"],
  ]);
  assert.equal(red.action, `rerun lint on ${B}; if they still fail, run ${CAP}`);
  assert.equal(capAction({}, "main", "", OPTIONS, ""), "run orch.py review-round --cap --ref main");
});

void test("B3.3: a dirty settled round asks for the committed range, before the gate holds", () => {
  const { action, gate } = report({}, { dirty: true });
  assert.deepEqual(gate, [
    ["observe", true],
    ["hold", "dirty-range"],
  ]);
  assert.equal(action, "review the committed range from a clean tree before landing");
  const red = report({ ci: { lines: [], failed: ["lint"], fixes: ["fix lint"] } }, { dirty: true });
  assert.equal(
    red.action,
    `fix lint; review the committed range from a clean tree before landing; rerun lint on ${B}, ` +
      "or fix the failures, review the delta, refresh the forge state for the fixed head, and " +
      "record the new review with <retry> --forge-state ''",
  );
});

void test("B3.4: a nonblocking round disposes the follow-ups, then runs land-check", () => {
  const risk = report({}, { finding_classes: { "follow-up": 2, "accepted-risk": 1 } });
  assert.deepEqual(risk.gate, [
    ["observe", false],
    ["passed", "override"],
  ]);
  assert.equal(
    risk.action,
    "group 2 follow-up finding(s) by cause; search topic issue; use canonical issue for P0–P2 or " +
      "gate gaps; otherwise file one issue per verifiable cause; add 1 line(s) to Accepted risk in " +
      `the PR body for main, then run ${LAND} --base ${A} --head ${B} --risk "$REVIEW_RISK"`,
  );
  const plain = report(
    { options: { ...OPTIONS, after_cap_nonblocking: ["follow-up"] }, a: { run_id: "r1" } },
    { finding_classes: { "accepted-risk": 2 }, base: "" },
  );
  assert.deepEqual(plain.gate, [
    ["observe", false],
    ["passed", null],
  ]);
  assert.equal(
    plain.action,
    "group 2 follow-up finding(s) by cause; search topic issue; use canonical issue for P0–P2 or " +
      "gate gaps; otherwise file one issue per verifiable cause; add 0 line(s) to Accepted risk in " +
      'the PR body for main, then run orch.py land-check --ref main --repo-name x --risk "$REVIEW_RISK"',
  );
  assert.equal(followupDisposition(0, 3, {}), "add 3 line(s) to Accepted risk");
  assert.equal(
    followupDisposition(1, 0, { followup_target: "#861" }),
    "group 1 follow-up finding(s) by cause; search topic issue; use canonical issue for P0–P2 or " +
      "gate gaps; otherwise comment on #861 for minor findings; add 0 line(s) to Accepted risk",
  );
});

void test("B3.5-B3.9: clean, classify, continue, the last fix round and redesign", () => {
  const clean = report();
  assert.deepEqual(clean.gate, [
    ["observe", true],
    ["passed", null],
  ]);
  assert.equal(clean.action, "review complete");
  const classify = report({}, { result: "findings", finding_classes: null, _cap_round: 9 });
  assert.deepEqual(classify.gate, [
    ["observe", false],
    ["hold", "classify"],
  ]);
  assert.equal(
    classify.action,
    "classify remaining findings and rerun review-round with --finding-class and the same --run-id",
  );
  const fix = report({}, { result: "findings" });
  assert.deepEqual(fix.gate, [
    ["observe", false],
    ["hold", "continue"],
  ]);
  assert.equal(fix.action, "fix the findings and re-review the delta");
  assert.equal(
    report({ n: 2 }, { result: "findings" }).action,
    `fix the findings and re-review the delta; ${LAST_FIX_ROUND}`,
  );
  const redesign = report(
    { ci: { lines: [], failed: [], fixes: ["fix lint"] } },
    {
      result: "design-gap",
    },
  );
  assert.equal(
    redesign.action,
    "stop-and-redesign; no fix round; one final review (orch.py select --role reviewer --ref main); " +
      "then see references/review.md#redesign-after-the-cap; run orch.py escalate --role implementer " +
      "--ref main --current <provider:model@effort> --cause rework --available <provider:model,...> " +
      "--complexity <complexity> --risk <risk>; fix lint",
  );
});

void test("B3.10: rework or blocking findings at the threshold escalate the implementer", () => {
  const found = report({ total: 3, rung: "p:m 1@high" }, { result: "findings" });
  assert.equal(
    found.action,
    "fix the findings and re-review the delta; run orch.py escalate --role implementer --ref main " +
      "--current 'p:m 1@high' --cause findings --findings 3 --available <provider:model,...> " +
      "--complexity <complexity> --risk <risk>",
  );
  assert.equal(
    report({ total: 2 }, { result: "findings" }).action,
    "fix the findings and re-review the delta",
  );
  assert.equal(report({ total: 5 }).action, "review complete");
  assert.throws(() => report({ total: 3, rung: undefined }, { result: "findings" }), PythonRaises);
  assert.equal(
    escalateStep("it's", "<x>", 1, 1),
    "; run orch.py escalate --role implementer --ref 'it'\"'\"'s' --current <x> --cause findings " +
      "--findings 1 --available <provider:model,...> --complexity <complexity> --risk <risk>",
  );
});

void test("the escalation step names the caller's forge URL where the ref is its key (#1616)", () => {
  const url = "https://github.com/o/x/pull/5";
  const a = { self_review: false, run_id: "r1", repo_dir: "/w", repo: null, ref: url };
  const found = report(
    { a, ref: "https:-github.com-o-x-pull-5", total: 3 },
    { result: "findings" },
  );
  assert.equal(
    found.action,
    `fix the findings and re-review the delta; run orch.py escalate --role implementer --ref ${url} ` +
      "--current <provider:model@effort> --cause findings --findings 3 --available " +
      "<provider:model,...> --complexity <complexity> --risk <risk>",
  );
  const other = report({ a, ref: "main", total: 3 }, { result: "findings" });
  assert.equal(other.action?.includes(" --ref main --current "), true, other.action);
});

void test("self-review counts against its limit and names the review to request", () => {
  const self = { self_review: 1, run_id: "r1" };
  assert.deepEqual(report({ a: self, n: 1 }).lines, [
    "self-review: 1/2 for main",
    "action: continue self-review if needed or request the cross-family review",
  ]);
  assert.deepEqual(report({ a: { ...self, available: "p:m" }, n: 2 }).lines, [
    "self-review: 2/2 for main",
    "action: stop self-review; request the independent review",
  ]);
});

void test("the preamble prints the round, families, range, resolved findings and CI lines", () => {
  const { lines } = report(
    {
      a: { run_id: "r1", review_discovery: "p:m" },
      ci: { lines: ["ci: red"], failed: [], fixes: [] },
    },
    { model: "m1", scope: "range-diff", old_base: B, old_head: A, resolves: ["r0", "r9"] },
  );
  assert.deepEqual(lines.slice(0, 5), [
    "round: 1/3 for main",
    "review relation: cross-family (same-model, fresh context); run r1",
    `evidence: ${B}..${A} -> ${A}..${B} (range-diff)`,
    "resolved findings: r0, r9",
    "ci: red",
  ]);
  const dirty = report({}, { delta_from: B, dirty: true, family: "" }).lines;
  assert.deepEqual(dirty.slice(0, 2), [
    "round: 1/3 for main",
    `evidence: ${B}..${B} (delta, dirty tree)`,
  ]);
  assert.equal(report({}, { resolves: "ab" }).lines[3], "resolved findings: a, b");
  for (const resolves of [[], "", null])
    assert.deepEqual(report({}, { resolves }).lines.slice(2, 4), [
      `evidence: ${A}..${B} (full)`,
      "action: review complete",
    ]);
  assert.equal(
    report({}, { model: undefined, implementer: undefined }).lines[1],
    "review families: anthropic -> openai; run r1",
  );
  assert.throws(() => report({}, { resolves: [1] }), PythonRaises);
  assert.equal(report({}, { resolves: { r0: 1, r1: 2 } }).lines[3], "resolved findings: r0, r1");
  assert.throws(() => report({}, { resolves: 1 }), PythonRaises);
});

void test("a clean red round warns unless the preference is off, and quotes the forge state", () => {
  const ci = { lines: [], failed: ["lint", "test"], fixes: [] };
  const red = report({ ci, a: { run_id: "r1", forge_state: "it's.json" } });
  assert.equal(red.lines[3], `advisory: clean review at ${B} has failed checks: lint, test`);
  assert.equal(
    red.action,
    `rerun lint, test on ${B}, or fix the failures, review the delta, refresh the forge state for ` +
      `the fixed head, and record the new review with <retry> --forge-state 'it'"'"'s.json'`,
  );
  const off = new Map([
    ["preferences", new Map([["review", new Map([["warn_red_ci_on_clean", false]])]])],
  ]);
  assert.equal(report({ ci, assets: off }).action, "review complete");
});

void test("the projection advisories print before the action", () => {
  const other = report({ a: { run_id: "r2" }, counterexample: true });
  assert.deepEqual(other.lines.slice(-3), [
    "advisory: decision projection mismatch; compare the gate story with the active action",
    "advisory: for each reviewer-prescribed rule, add a missing counterexample test using a real " +
      "input that the wrong rule would accept or reject",
    "action: review complete",
  ]);
  const { run_id: _, ...unnamed } = RECORDED;
  const events: unknown[][] = [];
  const port: RoundPort = {
    print: (line) => events.push([line]),
    hold: () => undefined,
    passed: () => undefined,
    fixRetry: () => "",
    observe: () => undefined,
  };
  reportReviewRound({ ...input({ counterexample: true }), recorded: unnamed }, port);
  assert.deepEqual(events.slice(-2), [
    ["advisory: decision projection unavailable; retry on the next run"],
    ["action: review complete"],
  ]);
});

void test("finding counts retain their types and mapping membership checks keys", () => {
  assert.throws(() => report({}, { finding_classes: { "follow-up": true } }), Defer);
  const named = { ...OPTIONS, after_cap_nonblocking: { "accepted-risk": 1 } };
  assert.deepEqual(
    report({ options: named }, { finding_classes: { "follow-up": 1 } }),
    report({}, { finding_classes: { "follow-up": 1 } }),
  );
  assert.throws(() => report({}, { finding_classes: { "accepted-risk": null } }), Defer);
  assert.throws(() => report({}, { finding_classes: ["follow-up"] }), PythonRaises);
  const text = { ...OPTIONS, after_cap_nonblocking: "accepted-risk" };
  const risk = report({ options: text }, { finding_classes: { "accepted-risk": 1 } });
  assert.deepEqual(risk.gate, [
    ["observe", false],
    ["passed", "override"],
  ]);
});

void test("a finding total past 2**53 defers, since Python adds its ints exactly (#1632 r1 F2)", () => {
  const options = { after_cap_nonblocking: ["accepted-risk"] };
  const counts = (accepted: number) => ({
    finding_classes: { "follow-up": 2, "accepted-risk": accepted },
  });
  assert.throws(() => projectedTotals(counts(2 ** 53 - 1), options), Defer);
  assert.equal(projectedTotals(counts(2 ** 53 - 3), options).issues, 2);
});
