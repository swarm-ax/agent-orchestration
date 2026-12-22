// Self-test of the linear-work tripwire: synthetic shapes built from counted reads and searches pass
// while they grow at most like n log n and fail from n^1.5 on, with or without a fixed cost per call.
// The counts are exact, so each verdict is the same on every machine and under any load.
import assert from "node:assert/strict";
import { test } from "node:test";

import { RATIO, assertLinear, counted, work } from "./work.process.test.ts";
import type { Shape } from "./work.process.test.ts";

const n = 1 << 14;
const items = (m: number) => Array.from({ length: m }, (_, at) => at);
/** `count` counted passes over m items. */
function passes(m: number, count: number): number {
  const list = counted(items(m));
  let total = 0;
  for (let pass = 0; pass < count; pass++) for (const item of list) total += item;
  return total;
}
// A fixed cost: one search of a million items, however small m is.
const million = items(1_000_000);
/** A shape whose call at size m runs `cost(m)`, plus the fixed cost when `fixed` is set. */
const shape = (name: string, cost: (m: number) => unknown, fixed = false, floor = 1): Shape => [
  name,
  (m) => () => {
    cost(m);
    if (fixed) million.indexOf(-1);
  },
  n,
  floor,
];
const linear = (m: number) => passes(m, 1);
/** A search of all m items for every item: n^2. */
function quadratic(m: number): void {
  const list = items(m);
  for (const item of counted(list)) list.indexOf(-1 - item);
}
/** n^2 through code that catches every error. */
function stubborn(m: number): void {
  const list = items(m);
  for (let at = 0; at < m; at++)
    try {
      list.indexOf(-1 - at);
    } catch {
      // Go on, as code with a broad catch would.
    }
}
/** Linear work plus a search up to the item on every k-th item: n^2/(2k) next to linear work. */
const strided = (k: number) => (m: number) => {
  const list = items(m);
  for (const item of counted(list)) if (item % k === 0) list.indexOf(item);
};

void test("the tripwire passes linear and n log n work, with or without a fixed cost", () => {
  for (const passing of [
    shape("linear", linear),
    shape("n log n", (m) => passes(m, Math.log2(m))),
    shape("linear + a fixed search of a million items", linear, true),
    shape("constant", () => undefined, true, 0),
  ])
    assert.doesNotThrow(() => assertLinear([passing]), passing[0]);
});

void test("the tripwire fails n^1.5, n^2 and a search on every 16th or 48th item", () => {
  for (const failing of [
    shape("n^1.5", (m) => passes(m, Math.sqrt(m))),
    shape("n^2", quadratic),
    shape("n^2 on every 16th item", strided(16)),
    shape("n^2 on every 48th item", strided(48)),
    shape("n^2 + a fixed search of a million items", quadratic, true),
    shape("n^2 that catches every error", stubborn),
    shape("a loop the counters cannot see", (m) => new Uint8Array(m).forEach(() => undefined)),
  ])
    assert.throws(() => assertLinear([failing]), { name: "AssertionError" }, failing[0]);
});

void test("the counted work of a call is exact and repeats on every run", () => {
  const call = () => strided(48)(n);
  const counts = Array.from({ length: 3 }, () => work(call).units);
  assert.deepEqual(counts, [counts[0], counts[0], counts[0]]);
  const growth = (k: number) =>
    (work(() => strided(k)(n)).units - work(() => strided(k)(n / 256)).units) /
    (work(() => strided(k)(n / 4)).units - work(() => strided(k)(n / 256)).units);
  // Both strides grow far past the limit (about 15x), where CPU time saw 11.8x for k = 48.
  for (const k of [16, 48]) assert.ok(growth(k) > 2 * RATIO, `stride ${k}: ${growth(k)}`);
});

void test("a call over its budget stops, even through code that catches every error", () => {
  for (const cost of [quadratic, stubborn]) {
    const { units, stopped } = work(() => cost(n), 10_000);
    assert.ok(stopped && units <= 10_000 + n, `${cost.name}: ${units} units`);
  }
});
