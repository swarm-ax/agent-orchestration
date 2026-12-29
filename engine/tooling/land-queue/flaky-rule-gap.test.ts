import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluateGap, type Issue, type Message } from "./flaky-rule-gap.ts";

const now = Date.parse("2027-01-01T00:00:00Z");
const occurrence = (id: number, stamp: string, queue = false): Message => ({
  body: queue
    ? `<!-- bisect-both-halves-green:${id}:1 -->`
    : `<!-- flaky-occurrence:${id}:1:${"a".repeat(64)} -->`,
  created_at: stamp,
  user: { login: "github-actions[bot]" },
});
const first = occurrence(4, "2026-12-30T00:00:00Z");
const later = occurrence(5, "2026-12-31T00:00:00Z");
const old = occurrence(6, "2026-11-30T00:00:00Z");
const file = "engine/src/example.test.ts";
const issue: Issue = {
  ...first,
  title: "Flaky test: src/example.test.ts",
  number: 3,
  state: "open",
  labels: [],
};
const changed = new Set([file]);

void test("promotes distinct recent incidents only when the old test passes lint", () => {
  assert.equal(
    evaluateGap(issue, [later], changed, false, now, () => true),
    "rule-gap",
  );
  assert.equal(
    evaluateGap(issue, [first, old], changed, false, now, () => true),
    undefined,
  );
  assert.equal(
    evaluateGap(issue, [later], changed, false, now, () => false),
    "covered",
  );
});

void test("one rejected batch meets the threshold and a production-only fix bypasses lint", () => {
  const pair = occurrence(6, "2026-12-31T00:00:00Z", true);
  assert.equal(
    evaluateGap(issue, [pair], changed, false, now, () => true),
    "rule-gap",
  );
  assert.equal(
    evaluateGap(issue, [pair], new Set(["engine/src/example.ts"]), true, now, () => {
      assert.fail("a production fix should not lint the test");
    }),
    "prod-fix",
  );
  for (const path of ["engine/src/another.test.ts", "engine/src/fixtures/sample.ts"]) {
    assert.equal(
      evaluateGap(issue, [pair], new Set([path]), true, now, () => true),
      undefined,
    );
  }
});
