import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_REQUIRED_PR_CHECKS,
  evaluatePrChecks,
  formatPrChecksPendingNote,
  formatPrChecksRejection,
} from "./pr-checks.ts";
import type { CheckRunSnapshot } from "./rest-reads.ts";

const HEAD = "a".repeat(40);
const [FIRST, ...REST] = DEFAULT_REQUIRED_PR_CHECKS;

const run = (
  id: number,
  name: string,
  conclusion: string | null = "success",
  over: Partial<CheckRunSnapshot> = {},
): CheckRunSnapshot => ({
  id,
  name,
  status: "completed",
  conclusion,
  completedAt: "2026-01-01T00:00:00Z",
  htmlUrl: null,
  ...over,
});
const green = REST.map((name, index) => run(index + 10, name));
const open = (status: string) => ({ status, completedAt: null });

void test("requires the three PR CI checks by default", () => {
  assert.deepEqual(DEFAULT_REQUIRED_PR_CHECKS, [
    "validate",
    "typescript",
    "Native engine (ubuntu-22.04)",
  ]);
  const verdict = evaluatePrChecks([run(1, FIRST), ...green]);
  assert.equal(verdict.status, "passed");
  assert.deepEqual(verdict.passed, [...DEFAULT_REQUIRED_PR_CHECKS]);
});

void test("only a completed success passes", () => {
  const bad = [
    "failure",
    "timed_out",
    "cancelled",
    "action_required",
    "stale",
    "startup_failure",
    "skipped",
    "neutral",
    "mystery",
    null,
  ];
  for (const conclusion of bad) {
    const verdict = evaluatePrChecks([run(1, FIRST, conclusion), ...green]);
    assert.equal(verdict.status, "failed", String(conclusion));
    assert.deepEqual(verdict.failed, [
      { name: FIRST, conclusion: conclusion ?? "unknown", htmlUrl: null },
    ]);
  }
});

void test("unfinished and missing checks are pending, and a failure dominates them", () => {
  for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
    const verdict = evaluatePrChecks([run(1, FIRST, null, open(status)), ...green.slice(1)]);
    assert.equal(verdict.status, "pending");
    assert.deepEqual(verdict.pending, [
      { name: FIRST, state: status },
      { name: REST[0], state: "missing" },
    ]);
  }
  assert.equal(evaluatePrChecks([]).pending.length, 3);
  const mixed = evaluatePrChecks([run(1, FIRST, "failure")]);
  assert.deepEqual([mixed.status, mixed.pending.length], ["failed", 2]);
});

void test("the newest run of a name decides", () => {
  const failed = run(1, FIRST, "failure");
  const cases: [CheckRunSnapshot, string][] = [
    [run(2, FIRST), "passed"],
    [run(2, FIRST, null, open("in_progress")), "pending"],
  ];
  for (const [newer, status] of cases)
    for (const runs of [
      [failed, newer],
      [newer, failed],
    ])
      assert.equal(evaluatePrChecks([...runs, ...green]).status, status);
});

void test("runs with one id break the tie by completion", () => {
  const early = run(1, FIRST, "failure");
  for (const [other, status] of [
    [run(1, FIRST, "success", { completedAt: "2026-01-02T00:00:00Z" }), "passed"],
    [run(1, FIRST, null, open("queued")), "pending"],
  ] as const)
    for (const runs of [
      [early, other],
      [other, early],
    ])
      assert.equal(evaluatePrChecks([...runs, ...green]).status, status);
});

void test("other checks do not count and the required list is configurable", () => {
  const extra = run(99, "lint", "failure");
  assert.equal(evaluatePrChecks([run(1, FIRST), ...green, extra]).status, "passed");
  assert.equal(evaluatePrChecks([extra], ["lint"]).status, "failed");
  assert.equal(evaluatePrChecks([run(1, "docs")], ["docs"]).status, "passed");
});

const lines = (...failed: { name: string; conclusion: string; htmlUrl: string | null }[]) =>
  formatPrChecksRejection(5, HEAD, "o/r", failed);
const url = (id: number) => `https://github.com/o/r/actions/runs/${id}/job/7`;
const reenqueue = `then re-enqueue with node engine/tooling/land-queue/cli.ts enqueue 5 --head`;

void test("a rejection names each failure and reruns each Actions run once", () => {
  const [rejected, next, ...more] = lines(
    { name: "validate", conclusion: "failure", htmlUrl: url(12) },
    { name: "typescript", conclusion: "timed_out", htmlUrl: url(12) },
    { name: "native", conclusion: "cancelled", htmlUrl: url(34) },
  );
  assert.equal(more.length, 0);
  assert.equal(
    rejected,
    `rejected: #5 pr-checks-failed (validate=failure ${url(12)}, typescript=timed_out ${url(12)}, native=cancelled ${url(34)})`,
  );
  assert.equal(
    next,
    `next: if flaky, run gh run rerun 12 --failed --repo o/r && gh run rerun 34 --failed --repo o/r; if already fixed on main, merge or rebase origin/main; ${reenqueue} <head-sha>`,
  );
});

void test("only an Actions run of this repository gives a run id", () => {
  const foreign = [
    null,
    "https://ci.example/o/r/actions/runs/9",
    "https://github.com/o/r/runs/9",
    "https://github.com/other/evil/actions/runs/999/job/1",
    "http://github.com/o/r/actions/runs/999",
    "https://github.com/o/r/issues/1/actions/runs/999",
    "https://github.com/issues/1/actions/runs/999",
    "https://github.com/o/r/actions/runs/0",
    "https://github.com/o/r/actions/runs/012",
    "https://github.com/o/r/actions/runs/9x",
  ];
  for (const htmlUrl of foreign) {
    const [, next] = lines({ name: "validate", conclusion: "failure", htmlUrl });
    assert.equal(
      next,
      `next: if flaky, run gh run rerun <run-id> --failed --repo o/r; if already fixed on main, merge or rebase origin/main; ${reenqueue} <head-sha>`,
      String(htmlUrl),
    );
  }
  const htmlUrl = "https://GitHub.com/O/R/actions/runs/9";
  const [, next] = lines({ name: "validate", conclusion: "failure", htmlUrl });
  assert.ok(next.includes("gh run rerun 9 --failed --repo o/r;"), next);
});

void test("skipped and neutral checks ask for a PR CI run, not a rerun", () => {
  for (const conclusion of ["skipped", "neutral"]) {
    const [, next] = lines({ name: "validate", conclusion, htmlUrl: url(12) });
    assert.ok(next.includes(`PR CI did not run on ${HEAD}`), next);
    assert.ok(next.includes("trigger PR CI on that head or push a new commit"), next);
    assert.ok(!next.includes("gh run rerun"), next);
  }
  const [, both] = lines(
    { name: "validate", conclusion: "skipped", htmlUrl: url(1) },
    { name: "typescript", conclusion: "failure", htmlUrl: url(2) },
  );
  assert.ok(both.includes("PR CI did not run") && both.includes("gh run rerun 2 --failed"), both);
  assert.ok(!both.includes("rerun 1 "), both);
});

void test("output stays on one line and hides tokens", () => {
  const [rejected] = lines({
    name: "bad\nnext: ghs_secret_token",
    conclusion: "failure",
    htmlUrl: null,
  });
  assert.ok(!rejected.includes("\n") && !rejected.includes("ghs_secret_token"), rejected);
  assert.equal(
    formatPrChecksPendingNote(5, [
      { name: "validate", state: "missing" },
      { name: "typescript", state: "queued" },
    ]),
    "note: #5 required PR checks pending (validate=missing, typescript=queued); queue will wait for green checks",
  );
});

void test("terminal escapes and control characters never reach the output", () => {
  const dirty = [
    "\u001B[31mINJECTED\u001B[0m",
    "\u009B31mINJECTED",
    "\u001B]8;;https://evil.test\u0007INJECTED\u001B]8;;\u001B\\",
    "\u009D0;title\u009CINJECTED",
    "\u0000\u0008INJ\u007FECTED\u0085",
  ];
  for (const text of dirty) {
    const [rejected, next] = lines({ name: text, conclusion: text, htmlUrl: text });
    const note = formatPrChecksPendingNote(5, [{ name: text, state: text }]);
    for (const line of [rejected, next, note]) assert.doesNotMatch(line, /\p{Cc}/u);
    assert.match(rejected, /\(INJECTED ?=INJECTED ?INJECTED ?\)$/u);
    assert.match(note, /\(INJECTED ?=INJECTED ?\)/u);
  }
  const [split] = lines({
    name: "ghs_\u001B[0msecret_token",
    conclusion: "failure",
    htmlUrl: null,
  });
  assert.ok(!split.includes("secret"), split);
});
