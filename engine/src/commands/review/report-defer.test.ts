// A report that defers prints and records nothing (#617 B4i): Python's rerun prints the whole report
// and makes its gate calls itself. Any other error still passes on the lines and gate calls before
// it, in order, as Python printed and made them before it raised.
import assert from "node:assert/strict";
import { test } from "node:test";

import { finishRecording, PythonRaises } from "./entry.ts";
import type { Finish, RoundPort, Row } from "./entry.ts";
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
};

function finish(recorded: Row, changes: Partial<Finish> = {}): Finish {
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
    assets: new Map(),
    root: "/w",
    repo: "x",
    snapshot: { rounds: [], decision: {}, final: {} },
    fixRound: false,
    bundle: () => undefined,
    ...changes,
  };
}

/** The port's calls in order: each line, each gate call and each observed decision. */
function port(events: unknown[][]): RoundPort {
  return {
    print: (line) => events.push(["print", line]),
    hold: (reason) => events.push(["hold", reason]),
    passed: (_inputs, manual) => events.push(["passed", manual ?? null]),
    fixRetry: () => "<retry>",
    observe: (allow) => events.push(["observe", allow]),
  };
}

const deferred = (input: Finish): unknown[][] => {
  const events: unknown[][] = [];
  assert.throws(() => finishRecording(input, port(events)), Defer);
  return events;
};

void test("a report that defers after the round, families and range lines prints nothing", () => {
  const events: unknown[][] = [];
  const input = finish({}, { ci: { lines: [], failed: ["lint"], fixes: [] } });
  const fixRetry = () => {
    throw new Defer("retry unavailable");
  };
  assert.throws(() => finishRecording(input, { ...port(events), fixRetry }), Defer);
  assert.deepEqual(events, []);
});

void test("a cap report that defers after the cap and redesign lines prints nothing", () => {
  // A redesign round's evidence that is not a list defers on that round's line.
  const rounds = [{ run_id: "r0", result: "findings", evidence: 1 }];
  const snapshot = { rounds, decision: { decision: "final-review" }, final: {} };
  const capped = finish({ cap_decision: "close-and-redesign" }, { snapshot });
  assert.deepEqual(deferred(capped), []);
});

const NONBLOCKING = { finding_classes: { "follow-up": 2, "accepted-risk": 1 } };

void test("a report that defers after the observed decision makes no gate call", () => {
  // The disposition tallies counts after observe and before passed.
  const unread = finish({ finding_classes: { "follow-up": true } });
  assert.deepEqual(deferred(unread), []);
});

void test("a report that defers after the gate passed makes no gate call", () => {
  // A `followup_target` Python would print with its repr is read after the gate passes.
  const target = { options: { ...OPTIONS, followup_target: ["#861"] } };
  assert.deepEqual(deferred(finish(NONBLOCKING, target)), []);
});

void test("any other error passes on the lines and gate calls before it, in order", () => {
  const events: unknown[][] = [];
  const broken = finish({ result: "findings" }, { total: 3, rung: undefined });
  assert.throws(() => finishRecording(broken, port(events)), PythonRaises);
  assert.deepEqual(events, [
    ["print", "round: 1/3 for main"],
    ["print", "review families: anthropic -> openai; run r1"],
    ["print", `evidence: ${A}..${B} (full)`],
    ["observe", false],
    ["hold", "continue"],
  ]);
});

void test("a report that ends passes on its lines and gate calls in order", () => {
  const events: unknown[][] = [];
  assert.equal(finishRecording(finish({}), port(events)), 0);
  assert.deepEqual(events, [
    ["print", "round: 1/3 for main"],
    ["print", "review families: anthropic -> openai; run r1"],
    ["print", `evidence: ${A}..${B} (full)`],
    ["observe", true],
    ["passed", null],
    ["print", "action: review complete"],
  ]);
});

void test("a gate call goes through the round's held output when the port passes one", () => {
  const events: unknown[][] = [];
  const write = (change: () => void) => {
    events.push(["write"]);
    change();
  };
  assert.equal(finishRecording(finish({}), { ...port(events), write }), 0);
  assert.deepEqual(events, [
    ["print", "round: 1/3 for main"],
    ["print", "review families: anthropic -> openai; run r1"],
    ["print", `evidence: ${A}..${B} (full)`],
    ["write"],
    ["observe", true],
    ["write"],
    ["passed", null],
    ["print", "action: review complete"],
  ]);
});
