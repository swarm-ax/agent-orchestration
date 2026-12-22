import assert from "node:assert/strict";
import test from "node:test";

import { aggregate, compare, flips, passK } from "./stats.ts";

const outcome = (scenario: string, passed: number, trials = 3) => ({ scenario, passed, trials });

await test("pass^k is one only when all k trials pass, and unbiased for more trials", () => {
  assert.equal(passK(outcome("a", 3), 3), 1);
  assert.equal(passK(outcome("a", 2), 3), 0);
  assert.equal(passK(outcome("a", 4, 5), 3), 4 / 10);
  assert.throws(
    () => passK(outcome("a", 1, 2), 3),
    (error: unknown) => error instanceof Error && error.message.startsWith("action: "),
  );
});

await test("the aggregate averages scenarios and an empty set is zero", () => {
  assert.equal(
    aggregate([outcome("a", 3), outcome("b", 0), outcome("c", 3), outcome("d", 2)], 3),
    0.5,
  );
  assert.equal(aggregate([], 3), 0);
});

await test("a difference inside one binomial standard error is within, a larger one is not", () => {
  const same = Array.from({ length: 10 }, (_, index) => outcome(`s${index}`, index < 8 ? 3 : 0));
  assert.equal(compare(same, same, 3).within, true);
  const worse = Array.from({ length: 10 }, (_, index) => outcome(`s${index}`, index < 2 ? 3 : 0));
  const result = compare(same, worse, 3);
  assert.ok(Math.abs(result.difference - 0.6) < 1e-9);
  assert.equal(result.within, false);
  const close = Array.from({ length: 10 }, (_, index) => outcome(`s${index}`, index < 7 ? 3 : 0));
  assert.equal(compare(same, close, 3).within, true);
});

await test("a scenario flipping from all trials to none, or back, is reported", () => {
  const before = [outcome("a", 3), outcome("b", 0), outcome("c", 3), outcome("d", 1)];
  const after = [outcome("a", 0), outcome("b", 3), outcome("c", 2), outcome("d", 1)];
  assert.deepEqual(flips(before, after), ["a", "b"]);
});

await test("unequal scenario counts use the pooled binomial standard error", () => {
  const small = [
    outcome("a", 3),
    outcome("b", 3),
    outcome("c", 3),
    ...[0, 0, 0].map((_, i) => outcome("d" + i, 0)),
  ];
  const large = [
    ...Array.from({ length: 5 }, (_, i) => outcome("e" + i, 3)),
    ...Array.from({ length: 15 }, (_, i) => outcome("f" + i, 0)),
  ];
  const result = compare(small, large, 3);
  assert.ok(Math.abs(result.standardError - 0.2148) < 1e-3);
  assert.equal(result.within, false);
});

await test("a large trial count does not overflow pass^k", () => {
  assert.ok(Math.abs(passK(outcome("a", 1099, 1100), 550) - 0.5) < 1e-9);
});
