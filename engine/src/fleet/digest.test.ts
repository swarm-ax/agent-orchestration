import assert from "node:assert/strict";
import test from "node:test";

import type { ObserverEnvelope } from "../singleflight/entry.ts";
import { nextScheduleMs, OwnerDigest } from "./digest.ts";

const day = 86_400_000;
// The key's jitter offset is its first slot after time -1.
const scheduleJitterMs = (key: string, spreadMs: number) => nextScheduleMs(key, -1, spreadMs);
let clock = 10 * day;
const digestOf = (cap: number, maxSeen?: number) =>
  new OwnerDigest({ cap, nowMs: () => clock, ...(maxSeen === undefined ? {} : { maxSeen }) });

function envelope(n: number, over: Partial<ObserverEnvelope> = {}): ObserverEnvelope {
  return {
    cursor: n,
    key: JSON.stringify(["org/repo", n, null, null, null]),
    repo: "org/repo",
    number: n,
    state: "merged",
    previousState: "open",
    headRefOid: undefined,
    runId: undefined,
    attempt: undefined,
    atMs: n,
    requiresResponse: false,
    requestsWork: false,
    ...over,
  };
}
const eight = Array.from({ length: 8 }, (_, i) => envelope(i + 1));

void test("the daily cap bounds items and counts what it suppressed", () => {
  clock = 10 * day;
  const result = digestOf(5).collect({ envelopes: eight });
  assert.equal(result.items.length, 5);
  assert.equal(result.suppressed, 3);
  assert.deepEqual(
    result.items.map((i) => i.atMs),
    [1, 2, 3, 4, 5],
  );
  // Counterexample: a larger cap lets every item through.
  const wide = digestOf(8).collect({ envelopes: eight });
  assert.deepEqual([wide.items.length, wide.suppressed], [8, 0]);
});

void test("the cap spans calls in a day, resets next day, and suppressed items return", () => {
  clock = 10 * day;
  const digest = digestOf(5);
  assert.equal(digest.collect({ envelopes: eight }).items.length, 5);
  const same = digest.collect({ envelopes: eight });
  assert.deepEqual([same.items.length, same.suppressed], [0, 3]);
  clock = 11 * day;
  const next = digest.collect({ envelopes: eight });
  assert.deepEqual(
    next.items.map((i) => i.atMs),
    [6, 7, 8],
  );
  assert.equal(next.suppressed, 0);
});

void test("every policy reuse is listed whatever the cap", () => {
  const policyReuses = Array.from({ length: 7 }, (_, i) => ({
    id: `p${i}`,
    policy: "reuse",
    atMs: 7 - i,
  }));
  for (const cap of [0, 2]) {
    const result = digestOf(cap).collect({ policyReuses, envelopes: eight });
    assert.equal(result.policyReuses.length, 7);
    assert.equal(result.items.length, cap);
    assert.deepEqual(
      result.policyReuses.map((p) => p.atMs),
      [1, 2, 3, 4, 5, 6, 7],
    );
  }
  const twice = digestOf(5).collect({ policyReuses: [...policyReuses, ...policyReuses] });
  assert.equal(twice.policyReuses.length, 7);
});

void test("only transitions produce items, once each", () => {
  clock = 10 * day;
  const digest = digestOf(5);
  const restated = envelope(1, { previousState: "open", state: "open" });
  const fresh = envelope(2, { previousState: undefined, state: "open" });
  assert.deepEqual(
    digest
      .collect({ envelopes: [restated, fresh, fresh, envelope(3), envelope(3)] })
      .items.map((i) => i.id),
    [`t:${fresh.key}:open`, `t:${envelope(3).key}:merged`],
  );
  assert.equal(digest.collect({ envelopes: [fresh, envelope(3)] }).items.length, 0);
  // The same item moving to a new state is a new transition.
  const reopened = envelope(3, { previousState: "merged", state: "open" });
  assert.equal(digest.collect({ envelopes: [reopened] }).items.length, 1);
});

void test("non-breaking releases never produce a push notice", () => {
  clock = 10 * day;
  const quiet = [1, 2, 3].map((n) => ({
    repo: "org/repo",
    version: `v1.${n}.0`,
    breaking: false,
    atMs: n,
  }));
  const result = digestOf(5).collect({ releases: quiet });
  assert.equal(result.pushNotices.length, 0);
  assert.equal(result.items.length, 3);
  // Counterexample: a breaking release is the one case that does notify, informationally.
  const loud = digestOf(5).collect({
    releases: [...quiet, { repo: "org/repo", version: "v2.0.0", breaking: true, atMs: 4 }],
  });
  assert.deepEqual(loud.pushNotices, [
    {
      id: "r:org/repo:v2.0.0",
      repo: "org/repo",
      version: "v2.0.0",
      requiresResponse: false,
      requestsWork: false,
    },
  ]);
  assert.equal(loud.items[0]?.summary, "org/repo v2.0.0 (breaking)");
});

void test("a breaking release notifies once and not when the cap suppresses it", () => {
  clock = 10 * day;
  const digest = digestOf(1);
  const breaking = { repo: "org/repo", version: "v2.0.0", breaking: true, atMs: 9 };
  assert.equal(digest.collect({ releases: [breaking] }).pushNotices.length, 1);
  assert.equal(digest.collect({ releases: [breaking] }).pushNotices.length, 0);
  assert.equal(digestOf(0).collect({ releases: [breaking] }).pushNotices.length, 0);
});

void test("every record is informational", () => {
  clock = 10 * day;
  const result = digestOf(5).collect({
    envelopes: [envelope(1)],
    releases: [{ repo: "org/repo", version: "v1", breaking: true, atMs: 1 }],
    policyReuses: [{ id: "p", policy: "x", atMs: 1 }],
  });
  for (const record of [...result.items, ...result.policyReuses, ...result.pushNotices])
    assert.deepEqual([record.requiresResponse, record.requestsWork], [false, false]);
});

void test("output order ignores input order", () => {
  clock = 10 * day;
  const releases = [
    { repo: "org/repo", version: "v1", breaking: false, atMs: 1 },
    { repo: "org/repo", version: "v2", breaking: true, atMs: 50 },
  ];
  const forward = digestOf(20).collect({ envelopes: eight, releases });
  const backward = digestOf(20).collect({
    envelopes: eight.toReversed(),
    releases: releases.toReversed(),
  });
  assert.deepEqual(forward, backward);
  assert.equal(forward.items[0]?.kind, "release"); // breaking first
  assert.equal(forward.items.at(-1)?.summary, "org/repo v1");
});

void test("scope limits items to the named repos", () => {
  clock = 10 * day;
  const other = envelope(9, { repo: "org/other" });
  const scoped = digestOf(5).collect({
    envelopes: [...eight.slice(0, 2), other],
    scope: { repos: ["org/other"] },
  });
  assert.deepEqual(
    scoped.items.map((i) => i.repo),
    ["org/other"],
  );
  assert.equal(digestOf(5).collect({ envelopes: [...eight.slice(0, 2), other] }).items.length, 3);
  assert.equal(digestOf(5).collect({ envelopes: [other], scope: { repos: [] } }).items.length, 0);
});

void test("remembered ids stay bounded", () => {
  clock = 10 * day;
  const digest = digestOf(100, 2);
  digest.collect({ envelopes: eight.slice(0, 3) });
  // The oldest id was forgotten, so it is reported again; the newest two are not.
  assert.deepEqual(
    digest.collect({ envelopes: eight.slice(0, 3) }).items.map((i) => i.atMs),
    [1],
  );
});

void test("invalid caps are rejected", () => {
  for (const cap of [-1, 1.5, Number.NaN]) assert.throws(() => digestOf(cap), RangeError);
});

void test("schedule jitter is deterministic, bounded, spread, and never random", (t) => {
  const random = t.mock.method(Math, "random", () => {
    throw new Error("Math.random must not be used");
  });
  const keys = Array.from({ length: 100 }, (_, i) => `org/repo-${i}`);
  const first = keys.map((key) => scheduleJitterMs(key, 60_000));
  assert.deepEqual(
    first,
    keys.map((key) => scheduleJitterMs(key, 60_000)),
  );
  assert.ok(first.every((ms) => Number.isInteger(ms) && ms >= 0 && ms < 60_000));
  assert.ok(new Set(first).size > 90);
  assert.equal(random.mock.callCount(), 0);
  assert.throws(() => scheduleJitterMs("k", 0), RangeError);
});

void test("the next slot is on the key's own grid and strictly in the future", () => {
  const interval = 3_600_000;
  const offset = scheduleJitterMs("org/a", interval);
  for (const now of [0, offset - 1, offset, offset + 1, 5 * interval + 7]) {
    const slot = nextScheduleMs("org/a", now, interval);
    assert.ok(slot > now && slot - now <= interval);
    assert.equal(slot % interval, offset);
  }
  assert.notEqual(nextScheduleMs("org/a", 0, interval), nextScheduleMs("org/b", 0, interval));
  assert.equal(nextScheduleMs("org/a", 0, interval, 1), interval);
});

void test("a clock stepping backwards never reopens the daily cap", () => {
  const digest = digestOf(5);
  clock = 10 * day;
  assert.equal(digest.collect({ envelopes: eight }).items.length, 5);
  clock = 10 * day - 1;
  const back = digest.collect({ envelopes: eight });
  assert.deepEqual([back.items.length, back.suppressed, back.day], [0, 3, 10]);
  clock = 10 * day;
  assert.equal(digest.collect({ envelopes: eight }).items.length, 0);
  clock = 11 * day;
  assert.equal(digest.collect({ envelopes: eight }).items.length, 3);
});

void test("a breaking release repeated in one call notifies once", () => {
  clock = 10 * day;
  const rel = { repo: "org/repo", version: "v2.0.0", breaking: true, atMs: 1 };
  const result = digestOf(5).collect({ releases: [rel, rel, { ...rel, atMs: 2 }] });
  assert.equal(result.items.length, 1);
  assert.deepEqual(
    result.pushNotices.map((n) => n.id),
    ["r:org/repo:v2.0.0"],
  );
});

void test("policy reuses are listed once across calls, stay uncapped, and memory is bounded", () => {
  clock = 10 * day;
  const reuse = (id: string, atMs: number) => ({ id, policy: "reuse", atMs });
  const digest = digestOf(0, 2);
  assert.deepEqual(
    digest.collect({ policyReuses: [reuse("a", 1), reuse("b", 2)] }).policyReuses.length,
    2,
  );
  assert.equal(
    digest.collect({ policyReuses: [reuse("a", 1), reuse("b", 2)] }).policyReuses.length,
    0,
  );
  assert.deepEqual(
    digest.collect({ policyReuses: [reuse("c", 3), reuse("c", 3)] }).policyReuses.map((p) => p.id),
    ["c"],
  );
  // "a" was evicted by the bound, so it is listed again; "b" and "c" are still remembered.
  assert.deepEqual(
    digest
      .collect({ policyReuses: [reuse("a", 1), reuse("b", 2), reuse("c", 3)] })
      .policyReuses.map((p) => p.id),
    ["a"],
  );
});

void test("novelty is decided before remembering, even with duplicates in the batch", () => {
  clock = 10 * day;
  const digest = digestOf(100, 2);
  digest.collect({ envelopes: eight.slice(0, 3) }); // remembers e2 and e3, forgets e1
  const [e1, e2, e3] = eight;
  assert.ok(e1 !== undefined && e2 !== undefined && e3 !== undefined);
  assert.deepEqual(
    digest.collect({ envelopes: [e1, e2, e3, e1] }).items.map((i) => i.atMs),
    [1],
  );
});

void test("equal timestamps order by id, whatever the input order", () => {
  clock = 10 * day;
  const same = [3, 1, 2].map((n) => envelope(n, { atMs: 7 }));
  const ids = digestOf(5)
    .collect({ envelopes: same })
    .items.map((i) => i.id);
  assert.deepEqual(ids, ids.toSorted());
  assert.deepEqual(
    ids,
    digestOf(5)
      .collect({ envelopes: same.toReversed() })
      .items.map((i) => i.id),
  );
  const reuse = ["b", "a"].map((id) => ({ id, policy: "p", atMs: 1 }));
  assert.deepEqual(
    digestOf(5)
      .collect({ policyReuses: reuse })
      .policyReuses.map((p) => p.id),
    ["a", "b"],
  );
});

void test("a spread larger than the interval is clamped to the interval", () => {
  const interval = 1_000;
  for (let i = 0; i < 50; i++) {
    // 1500 is not a multiple of the interval, so an unclamped spread would skew the offsets.
    for (const spread of [interval * 100, 1_500]) {
      const slot = nextScheduleMs(`org/repo-${i}`, 0, interval, spread);
      assert.ok(slot > 0 && slot <= interval);
      assert.equal(slot, nextScheduleMs(`org/repo-${i}`, 0, interval, interval));
    }
  }
});

void test("invalid maxSeen is rejected", () => {
  for (const maxSeen of [0, -1, 1.5, Number.NaN, Infinity])
    assert.throws(() => digestOf(5, maxSeen), RangeError);
});
