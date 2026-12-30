import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { compare, decode, encode, join, receive, send, zero, type Hlc } from "./hlc.ts";
import { resolveShardSettings, SHARD_DEFAULTS } from "./settings.ts";

const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_".split("");
const node = fc.string({ unit: fc.constantFrom(...alphabet), minLength: 1, maxLength: 12 });
const hint = (needle: string) => (error: unknown) =>
  error instanceof Error && error.message.includes(needle);
const stamp = fc.record({
  wall: fc.integer({ min: 0, max: 2 ** 48 - 1 }),
  counter: fc.integer({ min: 0, max: 0xffff }),
  node,
});
const bytes = (text: string) => Buffer.from(text, "utf8");
const exhausted = (value: Hlc) => value.wall === 2 ** 48 - 1 && value.counter === 0xffff;

void test("encoding round-trips and sorts bytewise like compare", () => {
  fc.assert(
    fc.property(stamp, stamp, (a, b) => {
      assert.deepEqual(decode(encode(a)), { ...a });
      assert.equal(Math.sign(Buffer.compare(bytes(encode(a)), bytes(encode(b)))), compare(a, b));
    }),
  );
  for (const bad of ["", "0000000000g0-0000-a", "000000000000-0000-", "000000000000_0000-a"])
    assert.equal(decode(bad), undefined);
});

void test("send stays strictly monotonic under clock regress and duplicate readings", () => {
  fc.assert(
    fc.property(fc.array(fc.integer({ min: 0, max: 2 ** 40 }), { maxLength: 200 }), (readings) => {
      let clock = zero("a");
      for (const physical of readings) {
        const next = send(clock, physical);
        assert.equal(compare(next, clock), 1);
        assert.ok(next.wall >= physical);
        clock = next;
      }
    }),
  );
  const full: Hlc = { wall: 7, counter: 0xffff, node: "a" };
  assert.deepEqual(send(full, 3), { wall: 8, counter: 0, node: "a" });
});

void test("receive merges commutatively, associatively and idempotently", () => {
  const merge = (start: Hlc, seen: Hlc[]) =>
    seen.reduce((clock, remote) => receive(clock, remote, 2 ** 48, 1), start);
  fc.assert(
    fc.property(stamp, fc.array(stamp, { maxLength: 8 }), fc.integer(), (local, seen, seed) => {
      const start = { ...local, node: "local" };
      const shuffled = fc.sample(fc.shuffledSubarray(seen, { minLength: seen.length }), {
        seed,
        numRuns: 1,
      })[0];
      const once = merge(start, seen);
      assert.deepEqual(merge(start, shuffled ?? seen), once);
      assert.deepEqual(merge(start, [...seen, ...seen]), once);
      assert.equal(once.node, "local");
      // The merge is the latest input, so the exhausted branch cannot hide a wrong receive().
      const top = [start, ...seen].reduce(join);
      assert.deepEqual([once.wall, once.counter], [top.wall, top.counter]);
      // The last stamp of the domain has no successor: send() refuses it instead of wrapping.
      if (exhausted(once)) return assert.throws(() => send(once, 0), RangeError);
      const next = send(once, 0);
      for (const remote of [start, ...seen]) assert.equal(compare(next, remote), 1);
    }),
  );
  // Found by fast-check (seed -1963247595): the merge lands on the last stamp of the domain.
  const last = { wall: 2 ** 48 - 1, counter: 0xffff, node: "0" };
  const atEnd = receive({ wall: 0, counter: 0, node: "0" }, last, 0, 2 ** 48);
  assert.deepEqual(atEnd, last);
  assert.throws(() => send(atEnd, 0), hint("Invalid HLC"));
  const before = { ...last, counter: 0xfffe };
  assert.deepEqual(receive(zero("0"), before, 0, 2 ** 48), before);
  assert.deepEqual(send(before, 0), last);
  fc.assert(
    fc.property(stamp, stamp, stamp, (a, b, c) => {
      assert.deepEqual(join(a, b), join(b, a));
      assert.deepEqual(join(join(a, b), c), join(a, join(b, c)));
      assert.deepEqual(join(a, a), a);
    }),
  );
});

void test("receive rejects stamps beyond the drift bound", () => {
  assert.throws(
    () => receive(zero("a"), { wall: 1001, counter: 0, node: "b" }, 0, 1000),
    hint("max_drift_ms"),
  );
  assert.deepEqual(receive(zero("a"), { wall: 1000, counter: 2, node: "b" }, 0, 1000), {
    wall: 1000,
    counter: 2,
    node: "a",
  });
  assert.throws(() => zero("bad-node"), RangeError);
  const remote = { wall: 1, counter: 0, node: "b" };
  assert.throws(() => receive(zero("a"), remote, Number.NaN, 1000), hint("max_drift_ms"));
  assert.throws(() => receive(zero("a"), remote, 0, Number.NaN), hint("max_drift_ms"));
  assert.equal(receive(zero("a"), remote, 0, Number.POSITIVE_INFINITY).wall, 1);
});

void test("storage settings default to single and validate overrides", () => {
  assert.equal(resolveShardSettings(undefined), SHARD_DEFAULTS);
  assert.equal(SHARD_DEFAULTS.layout, "single");
  const custom = resolveShardSettings({ layout: "sharded", durability: "on", max_drift_ms: 5 });
  assert.deepEqual(custom, { ...SHARD_DEFAULTS, layout: "sharded", durable: true, maxDriftMs: 5 });
  const slowest = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
  assert.equal(resolveShardSettings({ lock_retry_max_ms: slowest }).lockRetryMaxMs, slowest);
  for (const bad of [
    [],
    { layout: "split" },
    { layout: "merged" },
    { durability: true },
    { lock_timeout_ms: 0 },
    { lock_retry_min_ms: 20 },
    { lock_retry_max_ms: slowest + 1 },
  ])
    assert.throws(() => resolveShardSettings(bad), hint("action: "));
});
