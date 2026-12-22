// Differential tests of the cap report and the report inputs against the real _finish_recording and
// _report_inputs, with the gate, the identity router and the ledger reader faked on both sides.
import { test } from "node:test";

import { body, finishArb, inputsArb, local } from "./cap-report-harness.process.test.ts";
import { compare, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const REPORT = [
  "self-review: ",
  "stop self-review",
  "continue self-review",
  "review families: ",
  "review relation: ",
  "(same-model, fresh context)",
  "evidence: ",
  "(range-diff)",
  ", candidate tree",
  ", dirty tree",
  "resolved findings: ",
  "advisory: clean review at ",
  "--forge-state",
  "git write-tree",
  "review-round --cap",
  "then report it to the user with the evidence",
  "; if they still fail, run ",
  "review the committed range from a clean tree before landing",
  "in the PR body for ",
  "otherwise comment on #861",
  "add 0 line(s) to Accepted risk",
  '"override"',
  "review complete",
  "classify remaining findings",
  "; last fix round before the cap",
  "stop-and-redesign; no fix round",
  "orch.py escalate --role implementer",
  "--cause rework",
  "--cause findings --findings",
  "fix lint first",
  "decision projection mismatch",
  "add a missing counterexample test",
];
const CAP = [
  "(final review)",
  "review cap: ",
  ": land",
  "follow its landing action",
  "rerun the failing checks on ",
  "redesign evidence for ",
  "close or park the PR",
  '--note \\"redesign: $REDESIGN_REF\\"',
  "ask whether to land or close and redesign",
  "Final review brief.",
  "record that review with ",
  "--final-review --role reviewer",
  "restore ledger access before reading review findings",
  "https://github.com/o/x/pull/5",
  "…",
];

void test("the round report matches _finish_recording", () => {
  const ops: Op[] = sample(finishArb, 900, 61701).map((spec) => ["finish", spec]);
  compare(ops, local, body, [...REPORT, ...CAP]);
});

void test("the report inputs match _report_inputs", () => {
  const ops: Op[] = sample(inputsArb, 500, 61703).map((spec) => ["inputs", spec]);
  compare(ops, local, body, [
    '"redesign"',
    '"entries"',
    "p:m1@high",
    "p/m1 @ low",
    "<provider:model@effort>",
  ]);
});
