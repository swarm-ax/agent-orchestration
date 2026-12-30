// The asPython guard: a ported rule reads its JSON arguments only once they are known to be parsed
// JSON, and rejects impossible runtime objects (#1521 r3).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  annotateRound,
  checkDivergence,
  checkFinalReview,
  hasFullCoverage,
  PythonRaises,
  recordPatch,
} from "./entry.ts";
import type { PatchHooks, Row } from "./entry.ts";
import { asPython } from "./python-rule.ts";
import { Defer } from "./report-text.ts";

const [A, B] = ["a".repeat(40), "b".repeat(40)];
const reviewed: Row = {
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
const decision: Row = { decision: "final-review", worker_run: "w1", base: A, head: B };
const verdict = (row: Row, decided: Row = decision) =>
  checkFinalReview(
    row,
    decided,
    null,
    () => "cap",
    () => "retry",
  );
const land = { kind: "decided", cap_decision: "land" };
const findings = (run: string, count: unknown): Row => ({
  run_id: run,
  result: "findings",
  finding_classes: { security: count },
});
const hooks: PatchHooks = {
  patchId: () => ({ patch: ["v1", "ff"] }),
  observe: (row) => ({ source: "manual", supplied: row.base }),
  compare: () => ({ kind: "patch-changed" }),
  retry: () => "retry",
};
const clean = { dirty: false, base: A, head: B };
const hygienic = (row: Row, earlier: unknown[], policy: unknown) =>
  annotateRound(row, earlier, policy, true, () => true);

void test("a list holds its indices and length only (#1521 r3 F2)", () => {
  // `pyEquals` skips a hole, and the walk missed a symbol or hidden key.
  assert.deepEqual(verdict({ ...reviewed, base: [A] }, { ...decision, base: [A] }), land);
  const hole: unknown[] = [];
  hole.length = 1;
  for (const base of [
    Object.assign(hole, { extra: 1 }),
    Object.assign([A], { extra: 1 }),
    Object.assign([A], { [Symbol("extra")]: 1 }),
    Object.defineProperty([A], 0, { enumerable: false }),
  ])
    assert.throws(() => verdict({ ...reviewed, base }, { ...decision, base: [A] }), TypeError);
  for (const row of [
    { ...reviewed, [Symbol("extra")]: 1 },
    Object.defineProperty({ ...reviewed }, "extra", { value: 1 }),
  ])
    assert.throws(() => verdict(row), TypeError);
});

void test("an options map is checked before any field of it is read (#1521 r3 F3)", () => {
  // A getter or a proxy could answer `errors` [0] to the check and [] to the rule.
  let reads = 0;
  const shifting = () => (++reads === 1 ? [0] : []);
  const rows = [[0, { base: A, head: B, dirty: false }]] as const;
  assert.equal(hasFullCoverage(rows, A, B, { errors: [0] }), false);
  assert.equal(hasFullCoverage(rows, A, B, {}), true);
  for (const options of [
    {
      get errors() {
        return shifting();
      },
    },
    new Proxy({}, { get: shifting }),
    Object.create(
      new Proxy(
        {},
        {
          getPrototypeOf: () => {
            reads++;
            return null;
          },
        },
      ),
    ) as object,
    {
      get verifiedRangeDiffs() {
        return reads++ > 0;
      },
    },
  ])
    assert.throws(() => hasFullCoverage(rows, A, B, options), TypeError);
  // The other rules' policy and options maps, and the maps inside them that the rules read.
  const proxy = new Proxy({}, { get: () => reads++ });
  for (const policy of [
    proxy,
    { "Review-options": proxy },
    { "Review-options": { hygiene_paths: proxy } },
  ])
    assert.throws(() => hygienic(clean, [], policy), TypeError);
  assert.throws(() => checkDivergence(findings("r3", 2), [findings("r1", 1)], proxy), TypeError);
  assert.throws(() => recordPatch({ ...clean, ref: "main" }, [], true, proxy, hooks), TypeError);
  assert.equal(reads, 0);
  // The coverage errors are row indexes, read exactly: JS reads 2**53 + 1 as 2**53.
  assert.throws(() => hasFullCoverage(rows, A, B, { errors: [2 ** 53] }), Defer);
});

void test("a symbol or function fails and a cycle defers, and a value held twice is walked once (#1521 r3)", () => {
  for (const resolves of [Symbol("r1"), () => "r1"])
    assert.throws(() => annotateRound({ resolves }, [], {}, true, () => false), TypeError);
  // No JSON parse makes a cycle, and JSON.stringify throws on one (#1521 final review).
  const loop: unknown[] = [];
  loop.push(loop);
  assert.throws(() => annotateRound({ resolves: loop }, [], {}, true, () => false), Defer);
  assert.throws(() => verdict({ ...reviewed, base: loop }, { ...decision, base: loop }), Defer);
  // A map met first as an earlier row is walked again in full where a rule reads it as a value.
  const options = { hygiene_paths: new Proxy(["docs/**"], {}) };
  assert.throws(() => hygienic(clean, [options], { "Review-options": options }), TypeError);
  // A value met first outside the decision fields is walked again where its numbers decide.
  const counts = { "follow-up": 1.5 };
  assert.deepEqual(verdict({ ...reviewed, note: counts }), land);
  const classified = { ...reviewed, note: counts, result: "findings", finding_classes: counts };
  assert.throws(() => verdict(classified), Defer);
});

void test("on inexact numbers a rule raises Python's class, and anything else defers (#1620 r1 F1)", () => {
  // Python raises on such a row whatever the float, so the port names the class it would raise.
  const inexact = { ...clean, finding_classes: { security: 1.5 } };
  assert.throws(
    () => hygienic(inexact, [], "x"),
    (error: unknown) =>
      error instanceof Defer &&
      error.cause instanceof PythonRaises &&
      error.cause.python === "AttributeError",
  );
  // A value read from the float defers without a cause, and a hook (git, which Python would run
  // again) defers before it runs.
  const policy = { "Review-options": { hygiene_paths: ["docs/**"] } };
  const calls: string[] = [];
  const failing = () => {
    calls.push("hygiene");
    throw new TypeError("hook");
  };
  const counted: PatchHooks = {
    patchId: (...args) => (calls.push("patchId"), hooks.patchId(...args)),
    observe: (...args) => (calls.push("observe"), hooks.observe(...args)),
    compare: (...args) => (calls.push("compare"), hooks.compare(...args)),
    retry: (...args) => (calls.push("retry"), hooks.retry(...args)),
  };
  const bare = (error: unknown) => error instanceof Defer && error.cause === undefined;
  assert.throws(() => hygienic(inexact, [], policy), bare);
  assert.throws(() => annotateRound(inexact, [], policy, true, failing), bare);
  assert.throws(
    () => recordPatch({ ...clean, ref: "main", lineage_depth: 1.5 }, [], true, {}, counted),
    bare,
  );
  assert.deepEqual(calls, []);
  assert.throws(() => annotateRound(clean, [], policy, true, failing), TypeError);
  assert.equal(recordPatch({ ...clean, ref: "main" }, [], true, {}, counted).kind, "patched");
  assert.deepEqual(calls, ["hygiene", "patchId", "observe"]);
});

void test("on inexact numbers a native error defers, where exact numbers let it through", () => {
  const broken = asPython((row: unknown) => {
    throw new TypeError(`port bug on ${JSON.stringify(row)}`);
  }, 1);
  assert.throws(
    () => broken({ lineage_depth: 1.5 }),
    (error: unknown) => error instanceof Defer && error.cause === undefined,
  );
  assert.throws(() => broken({ lineage_depth: 1 }), TypeError);
});

void test("on inexact numbers no hook argument is read: a getter and a list of methods (#1620 r2 F5)", () => {
  let reads = 0;
  const read = <T>(value: T): T => (reads++, value);
  const getter = Object.defineProperty({ ...hooks }, "patchId", {
    get: () => read(hooks.patchId),
    enumerable: true,
  });
  const listed = Object.assign([], {
    patchId: (...args: Parameters<PatchHooks["patchId"]>) => read(hooks.patchId(...args)),
    observe: (...args: Parameters<PatchHooks["observe"]>) => read(hooks.observe(...args)),
    compare: hooks.compare,
    retry: hooks.retry,
  }) as unknown as PatchHooks;
  const inexact = { ...clean, ref: "main", lineage_depth: 1.5 };
  for (const given of [getter, listed])
    assert.throws(
      () => recordPatch(inexact, [], true, {}, given),
      (error: unknown) => error instanceof Defer && error.cause === undefined,
    );
  assert.equal(reads, 0);
  for (const given of [getter, listed])
    assert.equal(recordPatch({ ...clean, ref: "main" }, [], true, {}, given).kind, "patched");
  assert.equal(reads, 3);
});
