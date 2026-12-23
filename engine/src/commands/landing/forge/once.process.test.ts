// F15.12-F15.20: `executeOneCall` against Python's real `_execute_one_call`. It runs over seeded
// namespaces, ranges, policies, environments and fake scripts (once-harness.process.test.ts) on
// base-world-harness's scripted git and clock. Both sides must match on:
// - the outcome, the gate's events and whether it dropped its inputs;
// - the namespace writes and every fake call (lock polls, sleeps, markers, forge calls);
// - the printed lines, the commits the checkout ends with and, without Python's git cache, every
//   git call.
// A deferred op left its namespace as it was, made no fake or git call and printed nothing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { python } from "./base-world-harness.process.test.ts";
import {
  ADAPTER_CALLS,
  compare,
  github,
  LABELS,
  RARE,
  UNSTABLE,
  withChecks,
} from "./once-compare-harness.process.test.ts";
import { ONCE_CALLS, onceOperations } from "./once-harness.process.test.ts";
import { RARE_NAME, UNICODE_CHECKS } from "./unicode-checks-harness.process.test.ts";

void test("4,000 seeded one-call executions match Python's _execute_one_call (F15.12-F15.20)", (t) => {
  const ops = onceOperations(617_82, 4000);
  const expected = python(ops, ONCE_CALLS);
  const seen = new Map<string, number>();
  const why = new Map<string, number>();
  const held = new Map<string, number>();
  let [cached, deferred, residual, kept] = [0, 0, 0, 0];
  for (const [index, op] of ops.entries()) {
    const got = compare(op, index, expected[index]);
    // A Defer past the call's first effect holds instead (#1737 R2).
    if ("declared" in got) {
      held.set(got.declared, (held.get(got.declared) ?? 0) + 1);
      continue;
    }
    if ("deferred" in got) {
      if (got.after) residual += 1;
      // Python went on to remove the marker this defer keeps.
      if (got.kept) kept += 1;
      deferred += 1;
      why.set(got.deferred, (why.get(got.deferred) ?? 0) + 1);
      continue;
    }
    if (op.cache) cached += 1;
    for (const key of got.keys) seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  assert.deepEqual(
    LABELS.filter((key) => !seen.has(key)),
    [],
    stats,
  );
  assert.deepEqual(
    RARE.filter((key) => (seen.get(key) ?? 0) < 10),
    [],
    stats,
  );
  assert.ok(kept >= 10, `marker kept ${kept}`);
  assert.ok(ops.length - deferred >= 3800, `compared ${ops.length - deferred}`);
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}: ${JSON.stringify([...why])}`);
  t.diagnostic(
    `deferred ${deferred} (after reads ${residual}, marker kept ${kept}) ${JSON.stringify([...why])}; held after an effect ${JSON.stringify([...held])}; cached ${cached}; ${stats}`,
  );
});

// #1737 R1: an executable adapter queued with a pending required check named Сборка deferred after
// its read and status, which Python then repeated on its way to a checks-pending hold.
void test("non-ASCII required checks defer before any adapter call or match Python, queued or merged (#1737 R1)", (t) => {
  const cases = onceOperations(617_1737, 800).flatMap((op, index) => {
    const tag = index % UNICODE_CHECKS.length;
    const checks = UNICODE_CHECKS[tag];
    const rare = JSON.stringify(checks).includes(RARE_NAME);
    return [true, false].map((queue) => ({ op: withChecks(op, checks, queue), queue, rare, tag }));
  });
  const expected = python(
    cases.map(({ op }) => op),
    ONCE_CALLS,
  );
  const seen = new Map<string, number>();
  const residual = new Map<string, number>();
  let before = 0;
  for (const [index, { op, queue, rare, tag }] of cases.entries()) {
    const got = compare(op, index, expected[index]);
    const where = `${github(op) ? "github" : "executable"} ${queue ? "queue" : "merge"}`;
    if ("declared" in got) continue;
    if ("deferred" in got) {
      if (!got.after) before += 1;
      const calls = got.fakes.filter((call) => ADAPTER_CALLS.has(String(call[0])));
      // Of the names, only the rare one's queue may defer after the reads, past which it calls
      // nothing; git output Python cannot decode may too (compare checks both).
      if (got.after && got.deferred === UNSTABLE) {
        assert.ok(rare && queue, `op ${index}: ${got.deferred}`);
        const shown = calls.map((call) =>
          call[0] === "forge" ? String(call[1]) : String(call[0]),
        );
        const key = `${where}: ${shown.join(", ")}`;
        residual.set(key, (residual.get(key) ?? 0) + 1);
      }
      continue;
    }
    const key = `${where} ${tag} ${got.keys[0] ?? ""}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  // The reviewer's case holds for Сборка as Python does, on either adapter; every list is compared.
  const cyrillic = UNICODE_CHECKS.findIndex(
    (checks) => JSON.stringify(checks) === '[{"name":"Сборка","status":"pending","required":true}]',
  );
  for (const where of ["executable queue", "github queue"])
    assert.ok(
      (seen.get(`${where} ${cyrillic} checks-pending: wait for required checks`) ?? 0) > 0,
      stats,
    );
  for (const where of ["executable queue", "github queue", "executable merge", "github merge"])
    for (const tag of UNICODE_CHECKS.keys())
      assert.ok(
        [...seen.keys()].some((key) => key.startsWith(`${where} ${tag} `)),
        `${where} ${tag}: ${stats}`,
      );
  const late = [...residual.values()].reduce((sum, count) => sum + count, 0);
  assert.ok(late > 0, "the rare name never reached the required checks");
  assert.ok(late < cases.length * 0.05, `deferred after the reads ${late}`);
  t.diagnostic(
    `deferred before any call ${before}, after the reads ${late} of ${cases.length}: ${JSON.stringify([...residual])}; ${stats}`,
  );
});
