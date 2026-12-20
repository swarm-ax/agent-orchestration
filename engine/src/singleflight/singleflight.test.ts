import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  buildPreflightGraphqlQuery,
  BurstShaper,
  EtagCache,
  inflightLockPath,
  Singleflight,
  withInflightFileLock,
} from "./entry.ts";

void test("ten concurrent callers share a promise and one execution", async () => {
  const flight = new Singleflight<number>();
  let calls = 0;
  const results = Array.from({ length: 10 }, () => flight.run("key", () => ++calls));
  for (const result of results) assert.equal(result, results[0]);
  assert.deepEqual(
    await Promise.all(results),
    Array.from({ length: 10 }, () => 1),
  );
  assert.equal(calls, 1);
  assert.equal(await flight.run("key", () => ++calls), 2);
});

void test("a failed load clears the shared slot", async () => {
  const flight = new Singleflight<number>();
  const failed = flight.run("key", () => {
    throw new Error("load failed");
  });
  assert.equal(
    flight.run("key", () => 0),
    failed,
  );
  await assert.rejects(failed, { message: "load failed" });
  assert.equal(await flight.run("key", () => 1), 1);
});

void test("fresh and stale hits, background failure, and expiry", async () => {
  let now = 0;
  const flight = new Singleflight<number>({
    freshTtlMs: 10,
    staleTtlMs: 20,
    nowMs: () => now,
  });
  const refresh = Promise.withResolvers<number>();
  let refreshes = 0;
  const load = () => {
    refreshes++;
    return refresh.promise;
  };

  assert.equal(await flight.run("key", () => 1), 1);
  now = 9;
  assert.equal(await flight.run("key", load), 1);
  assert.equal(refreshes, 0);
  now = 10;
  assert.deepEqual(await Promise.all([flight.run("key", load), flight.run("key", load)]), [1, 1]);
  assert.equal(refreshes, 1);
  refresh.reject(new Error("background refresh failed"));
  await setImmediate();

  assert.equal(await flight.run("key", () => 2), 1);
  await setImmediate();
  assert.equal(await flight.run("key", load), 2);
  now = 40;
  const expired = Promise.withResolvers<number>();
  const pending = flight.run("key", () => expired.promise);
  assert.equal(
    flight.run("key", () => 0),
    pending,
  );
  expired.resolve(3);
  assert.equal(await pending, 3);
});

void test("singleflight bounds cached entries and tracks undefined values", async () => {
  const flight = new Singleflight<number | undefined>({
    freshTtlMs: 10,
    maxEntries: 1,
    nowMs: () => 0,
  });
  assert.equal(await flight.run("a", () => undefined), undefined);
  assert.equal(await flight.run("a", () => 1), undefined);
  await flight.run("b", () => 2);
  assert.equal(await flight.run("a", () => 3), 3);
});

void test("inflight path contains only the SHA-256 digest and extension", () => {
  const dir = "/locks";
  assert.equal(
    inflightLockPath(dir, "abc"),
    join(dir, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad.lock"),
  );
  assert.equal(dirname(inflightLockPath(dir, "../../outside")), dir);
});

void test("file lock is exclusive, fails closed on symlinks, and releases on failure", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "singleflight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pending = Promise.withResolvers<number>();
  const first = withInflightFileLock(dir, "key", () => pending.promise);
  const unreachable = () => assert.fail("must keep the existing lock");
  await assert.rejects(withInflightFileLock(dir, "key", unreachable), { code: "EEXIST" });
  pending.reject(new Error("action failed"));
  await assert.rejects(first, { message: "action failed" });
  assert.equal(await withInflightFileLock(dir, "key", () => 1), 1);
  symlinkSync(join(dir, "missing"), inflightLockPath(dir, "key"));
  await assert.rejects(withInflightFileLock(dir, "key", unreachable), { code: "EEXIST" });
});

void test("releasing a lock preserves a replacement inode", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "singleflight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = inflightLockPath(dir, "key");
  await withInflightFileLock(dir, "key", () => {
    renameSync(path, `${path}.old`);
    writeFileSync(path, "replacement");
  });
  assert.equal(readFileSync(path, "utf8"), "replacement");
});

void test("conditional ETag responses reuse the body and record saved points", () => {
  let now = 0;
  const cache = new EtagCache<string | undefined>({ nowMs: () => now });
  assert.deepEqual(cache.requestHeaders("key"), {});
  cache.applyResponse("key", 200, new Headers({ ETag: 'W/"first"' }), "original");
  assert.deepEqual(cache.requestHeaders("key"), { "If-None-Match": 'W/"first"' });
  now = 100;
  assert.deepEqual(cache.applyResponse("key", 304, {}, undefined), {
    kind: "revalidated",
    body: "original",
    savedPoints: 1,
  });
  assert.deepEqual(cache.metadata("key"), { etag: 'W/"first"', validatedAtMs: 100 });
  cache.applyResponse("key", 200, { ETag: '"second"' }, "updated");
  assert.deepEqual(cache.requestHeaders("key"), { "If-None-Match": '"second"' });
  assert.deepEqual(cache.applyResponse("key", 304, {}, undefined), {
    kind: "revalidated",
    body: "updated",
    savedPoints: 1,
  });
  assert.deepEqual(cache.stats(), { hits304: 2, misses200: 2, entries: 1 });
});

void test("ETag cache bounds entries and rejects malformed validators", () => {
  const cache = new EtagCache({ maxEntries: 1, nowMs: () => 0 });
  cache.applyResponse("a", 200, { etag: '"a"' }, "a");
  cache.applyResponse("b", 200, { etag: '"b"' }, "b");
  assert.deepEqual(cache.applyResponse("a", 304, {}, undefined), {
    kind: "uncached-304",
    savedPoints: 0,
  });
  assert.equal(cache.stats().entries, 1);
  for (const etag of [1, '"ok"\n', "*", ['"a"']]) {
    cache.applyResponse("b", 200, { etag: '"b"' }, "b");
    cache.applyResponse("b", 200, { etag }, "new body");
    assert.deepEqual(cache.requestHeaders("b"), {});
  }
  assert.equal(cache.stats().entries, 0);
});

void test("GraphQL preflight validates every interpolated parameter", () => {
  const query = buildPreflightGraphqlQuery("some-owner", "repo.name_1", 23);
  assert.ok(query.includes('repository(owner: "some-owner", name: "repo.name_1")'));
  assert.ok(query.includes("pullRequest(number: 23)"));
  assert.ok(query.includes("statusCheckRollup"));
  for (const value of ["foo\n}", "foo\n", 'a"b', "a/b"]) {
    assert.throws(() => buildPreflightGraphqlQuery(value, "repo", 1), RangeError);
    assert.throws(() => buildPreflightGraphqlQuery("owner", value, 1), RangeError);
  }
  for (const value of [0, -1, 1.5, NaN, 2_147_483_648]) {
    assert.throws(() => buildPreflightGraphqlQuery("owner", "repo", value), RangeError);
  }
});

void test("only P0 can spend the 25 percent survival reserve", () => {
  const shaper = new BurstShaper({ capacity: 4, maxRate: 1, nowMs: () => 0 });
  shaper.enqueue({ repo: "a", priority: "P1", cost: 3, value: "regular" });
  assert.deepEqual(
    shaper.drain().map(({ value }) => value),
    ["regular"],
  );
  for (const priority of ["P1", "P2", "P3"] as const) {
    shaper.enqueue({ repo: "a", priority, cost: 1, value: priority });
  }
  assert.deepEqual(shaper.drain(), []);
  shaper.enqueue({ repo: "a", priority: "P0", cost: 1, value: "urgent" });
  assert.deepEqual(
    shaper.drain().map(({ value }) => value),
    ["urgent"],
  );
  assert.equal(shaper.stats().pending, 3);
});

void test("DRR takes turns across competing repos and preserves order within each repo", () => {
  const shaper = new BurstShaper({ capacity: 8, maxRate: 1, nowMs: () => 0 });
  for (const value of ["a1", "a2", "a3", "b1", "b2", "b3"]) {
    shaper.enqueue({ repo: value[0] ?? "", priority: "P1", cost: 1, value });
  }
  assert.deepEqual(
    shaper.drain().map(({ value }) => value),
    ["a1", "b1", "a2", "b2", "a3", "b3"],
  );
});

void test("DRR carries deficit for expensive requests and resumes across refills", () => {
  let now = 0;
  const shaper = new BurstShaper({ capacity: 4, maxRate: 1, nowMs: () => now });
  shaper.enqueue({ repo: "a", priority: "P1", cost: 3, value: "expensive" });
  for (const value of ["b1", "b2", "b3"]) {
    shaper.enqueue({ repo: "b", priority: "P1", cost: 1, value });
  }
  assert.deepEqual(
    shaper.drain().map(({ value }) => value),
    ["b1", "b2"],
  );
  now = 2000;
  assert.deepEqual(
    shaper.drain().map(({ value }) => value),
    ["expensive"],
  );
  now = 3000;
  assert.deepEqual(
    shaper.drain().map(({ value }) => value),
    ["b3"],
  );
});

void test("AIMD respects retry-after, decreases to a floor and recovers to the ceiling", () => {
  let now = 0;
  const shaper = new BurstShaper({
    capacity: 8,
    maxRate: 8,
    minRate: 3,
    additiveIncrease: 2,
    nowMs: () => now,
  });
  shaper.recordRateLimit(1000);
  assert.equal(shaper.stats().rate, 4);
  shaper.recordRateLimit(100);
  assert.equal(shaper.stats().rate, 3);
  shaper.enqueue({ repo: "a", priority: "P0", cost: 8, value: "urgent" });
  now = 999;
  assert.deepEqual(shaper.drain(), []);
  now = 1000;
  assert.equal(shaper.drain().length, 1);
  now = 2000;
  shaper.recordSuccess();
  assert.equal(shaper.stats().tokens, 3);
  assert.equal(shaper.stats().rate, 5);
  shaper.recordSuccess();
  shaper.recordSuccess();
  assert.equal(shaper.stats().rate, 8);
});

void test("shaper bounds total pending entries across repos and priorities", () => {
  const shaper = new BurstShaper({ capacity: 4, maxRate: 1, maxEntries: 2, nowMs: () => 0 });
  assert.equal(shaper.enqueue({ repo: "a", priority: "P0", cost: 1, value: 1 }), true);
  assert.equal(shaper.enqueue({ repo: "b", priority: "P3", cost: 1, value: 2 }), true);
  assert.equal(shaper.enqueue({ repo: "c", priority: "P1", cost: 1, value: 3 }), false);
  assert.equal(shaper.stats().pending, 2);
  assert.deepEqual(
    shaper.drain().map(({ value }) => value),
    [1, 2],
  );
  assert.equal(shaper.enqueue({ repo: "c", priority: "P1", cost: 1, value: 3 }), true);
});
