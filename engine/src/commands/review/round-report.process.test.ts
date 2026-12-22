// Differential test of the round report against the real _report_review_round, with the gate and
// the identity router faked on both sides.
import { test } from "node:test";

import { body, local, specArb } from "./round-report-harness.process.test.ts";
import { compare, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const FAMILIES = [
  "self-review: ",
  "stop self-review",
  "continue self-review",
  "request the cross-family review",
  "request the independent review",
  "review families: ",
  "review relation: same-family",
  "review relation: cross-family",
  "(same-model, fresh context)",
  "evidence: ",
  "(range-diff)",
  "(merge-resolution)",
  "(delta)",
  ", candidate tree",
  ", dirty tree",
  "resolved findings: a, b",
  "resolved findings: r0, r9",
  "checks: lint failed",
  "advisory: clean review at ",
  "--forge-state 'it'",
  "--forge-state ''",
  "git write-tree",
  "cd 'w dir'",
  '"ci-failed"',
  '"dirty-range"',
  "review-round --cap",
  "then report it to the user with the evidence",
  "; if they still fail, run ",
  "review the committed range from a clean tree before landing",
  "in the PR body for ",
  "otherwise comment on #861",
  "otherwise file one issue per verifiable cause",
  "add 0 line(s) to Accepted risk",
  "add 1 line(s) to Accepted risk",
  '"override"',
  "--repo ''",
  "review complete",
  "classify remaining findings",
  "; last fix round before the cap",
  "stop-and-redesign; no fix round",
  "orch.py --harness codex",
  "--ref https://github.com/o/x/pull/5",
  "escalate --role implementer --ref https://github.com/o/x/pull/5 ",
  "orch.py escalate --role implementer",
  "--current <provider:model@effort>",
  "--current 'p:m it'",
  "--cause rework",
  "--cause findings --findings",
  "fix lint first; ",
  "; fix lint first",
  "decision projection mismatch",
  "decision projection unavailable",
  "add a missing counterexample test",
];

void test("the round report matches _report_review_round", () => {
  const ops: Op[] = sample(specArb, 1200, 61702).map((spec) => ["round", spec]);
  compare(ops, local, body, FAMILIES);
});
