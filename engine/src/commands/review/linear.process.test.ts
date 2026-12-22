// Self-test of the linear-time tripwire: synthetic shapes that burn an exact amount of CPU per call
// pass while they grow at most like n log n and fail from n^1.5 on, with or without a fixed cost or
// one slow measurement.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assertLinear } from "./turn-harness.process.test.ts";
import type { Shape } from "./turn-harness.process.test.ts";

const cpu = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};
/** Spins until this process has used `ms` more milliseconds of CPU. */
function burn(ms: number): void {
  const end = cpu() + ms;
  while (cpu() < end);
}
/** A shape whose call at size m burns `cost(m / n)` ms, plus `fixed` ms however small m is. */
const shape = (name: string, cost: (scale: number) => number, fixed = 0): Shape => {
  const n = 1 << 16;
  return [name, (m) => () => burn(fixed + cost(m / n)), n];
};
// 40 ms of linear work at n.
const linear = (scale: number) => 40 * scale;
const quadratic = (ms: number) => (scale: number) => ms * scale * scale;
// An extra scan on every k-th item: n^2/k next to linear work. For k = 48 this is the growth review
// measured for a stray indexOf on every 48th item of 200k (42 to 500 ms, 11.8x), at a quarter of the CPU.
const strided = (k: number) => (scale: number) => 14.25 * scale + ((110.75 * 48) / k) * scale ** 2;

/** Linear, except that the first measurement at n runs 2.4 times slower, as under a load spike. */
function spiked(): Shape {
  const [name, make, n] = shape("linear with one slow measurement", linear);
  let slow = true;
  const first = (m: number) => () => burn(2.4 * linear(m / n));
  return [name, (m) => (m === n && slow ? ((slow = false), first(m)) : make(m)), n];
}

void test("the tripwire passes linear and n log n growth, with or without a fixed cost", () => {
  for (const passing of [
    shape("linear", linear),
    spiked(),
    shape("n log n", (scale) => 40 * scale * (1 + Math.log2(scale) / 16)),
    shape("linear + 220 ms per call", (scale) => 200 * scale, 220),
    shape("constant", () => 0.01),
  ])
    assert.doesNotThrow(() => assertLinear([passing]), passing[0]);
});

void test("the tripwire fails n^1.5, n^2 and a quadratic term on every 16th or 48th item", () => {
  for (const failing of [
    shape("n^1.5", (scale) => 160 * scale ** 1.5),
    shape("n^2", quadratic(320)),
    shape("n^2 on every 16th item", strided(16)),
    shape("n^2 on every 48th item", strided(48)),
    shape("n^2 + 220 ms per call", quadratic(400), 220),
  ])
    assert.throws(() => assertLinear([failing]), { name: "AssertionError" }, failing[0]);
});
