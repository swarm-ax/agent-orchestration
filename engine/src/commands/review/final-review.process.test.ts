// Differential test against the Python oracle for _identified_review_run and check_result (the final
// review after the cap), with the `review-round --cap` command stubbed. Then a check, by counted work,
// that it stays linear.
import { test } from "node:test";

import fc from "fast-check";

import { checkFinalReview, identifiedReviewRun } from "./entry.ts";
import type { Row } from "./entry.ts";
import {
  A,
  B,
  C,
  ODD_KEYS,
  assertLinear,
  classes,
  compare,
  json,
  mostly,
  own,
  recorder,
  sample,
} from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const body = String.raw`
def cap_command(core, a, ref, repo, root=None, *rest):
    note("capCommand", None, ref, repo)
    return f"<cap#{len(calls) - 1}>"

cap.cap_command = cap_command

def final(row, decision, recorded):
    del calls[:]
    try:
        cap.check_result(core, None, row, decision, recorded, None, retry)
    except ValueError as exc:
        return ["invalid", str(exc), list(calls)]
    return ["decided", row["cap_decision"], list(calls)]

OPS = {
    "identified": lambda row: bool(core._review_ranges._identified_review_run(core, row)),
    "final": final,
}
`;

const LOCAL: Record<string, (...args: unknown[]) => unknown> = {
  identified: (row) => identifiedReviewRun(row as Row),
  final: (row, decision, recorded) => {
    const { calls, hooks } = recorder();
    const capCommand = (ref: unknown, repo: unknown) =>
      `<cap#${calls.push(json(["capCommand", ref, repo])) - 1}>`;
    const answer = checkFinalReview(row as Row, decision as Row, recorded, capCommand, hooks.retry);
    return answer.kind === "invalid"
      ? ["invalid", answer.message, calls]
      : ["decided", answer.cap_decision, calls];
  },
};

const reviewer = fc.record(
  {
    run_id: mostly<unknown>("w1", "w2", "bad id", 1),
    ref: fc.constantFrom("main"),
    repo: fc.constantFrom("x"),
    base: mostly(A, B),
    head: mostly(B, C),
    dirty: mostly<unknown>(false, true, 0),
    delta_from: mostly(null, C),
    scope: mostly(null, "range-diff"),
    role: mostly("reviewer", "implementer"),
    provider: mostly<unknown>("p", " p", "p q", "", "a:b", "p@x", 1),
    model: mostly("m", "m ", "", "a;b", "m@x", "\t"),
    effort: mostly("high", "HIGH", " high ", "x@high", "huge", "", "unknown", "none"),
    result: fc.constantFrom("clean", "findings", "regression", "design-gap"),
    finding_classes: classes,
  },
  {
    requiredKeys: [
      "run_id",
      "ref",
      "repo",
      "base",
      "head",
      "dirty",
      "role",
      "provider",
      "model",
      "effort",
      "result",
    ],
  },
);
const decisionArb = fc.record(
  {
    decision: mostly("final-review", "ask", "close-and-redesign"),
    worker_run: mostly("w1", "w%31", null),
    base: fc.constantFrom(A),
    head: fc.constantFrom(B),
  },
  { requiredKeys: ["decision", "worker_run", "base", "head"] },
);
const final: Row = {
  run_id: "w1",
  repo: "x",
  ref: "main",
  base: A,
  head: B,
  dirty: false,
  role: "reviewer",
  provider: "p",
  model: "m",
  effort: "high",
  result: "clean",
};
const decided: Row = { decision: "final-review", worker_run: "w1", base: A, head: B };

function boundaries(): Op[] {
  const findings = (counts: unknown): Op => [
    "final",
    { ...final, result: "findings", finding_classes: counts },
    decided,
    null,
  ];
  return [
    ...ODD_KEYS.map((key) => findings({ ...own(key, 1), "follow-up": 1 })),
    ...ODD_KEYS.map((key) => findings([key, "security"])),
    ["final", final, { ...decided, decision: "ask" }, null],
    ["final", final, decided, { cap_decision: "land" }],
    ["final", { ...final, dirty: true }, decided, null],
    ["final", { ...final, role: "implementer" }, decided, null],
    ["final", final, { worker_run: "w1" }, null],
    ["final", { ...final, result: "regression", finding_classes: 5 }, decided, null],
    findings({}),
    findings({ "follow-up": 1 }),
    findings({ security: 1 }),
    findings(["hang"]),
    findings("xci-failx"),
    findings(5),
    ["identified", { ...final, effort: "x@HIGH" }],
    ["identified", { ...final, provider: " p", effort: " high " }],
  ];
}

void test("the final review after the cap matches the Python oracle", () => {
  const recorded = mostly<unknown>(null, {}, { cap_decision: "land" });
  const ops = [
    ...boundaries(),
    ...sample(reviewer, 800, 617_47).map((row): Op => ["identified", row]),
    ...sample(fc.tuple(reviewer, decisionArb, recorded), 3000, 617_48).map(
      ([row, decision, prior]): Op => ["final", row, decision, prior],
    ),
  ].map(json);
  compare(ops, LOCAL, body, [
    "run <cap#0>",
    "record a clean-tree full review of the pinned range",
    "record the pinned reviewer identity and evidence",
    "classify the final review findings",
    '["decided","land"',
    '["decided","close-and-redesign"',
    '["ok",true]',
    '["ok",false]',
    '["crash","KeyError"]',
    '["crash","TypeError"]',
  ]);
});

void test("the final review takes linear work in its classes", () => {
  // Plain inputs: asPython defers a proxy, so `counted()` reads cannot reach the rule (#1521 r2 F3).
  const { hooks } = recorder();
  assertLinear([
    [
      "a final review of n classes",
      (n) => {
        const row = {
          ...final,
          result: "findings",
          finding_classes: Array.from({ length: n }, (_, at) => `k${at}`),
        };
        return () => checkFinalReview(row, decided, null, () => "", hooks.retry);
      },
      200_000,
    ],
  ]);
});
