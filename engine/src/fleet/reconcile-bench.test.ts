import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { FakeForge, virtualTime } from "../../tooling/tests/fake-forge.ts";
import { BatchObserver, ForgeClient } from "../singleflight/entry.ts";
import { Singleflight } from "../singleflight/singleflight.ts";
import { fleetDefaults, resolveFleetConfig, type FleetConfig } from "./config.ts";
import { reconcileFleet, type ReconcileWanted } from "./reconcile.ts";
import { FleetRuntime } from "./runtime.ts";

// 42 s for 100 repos sequentially is the measured baseline in #607: 420 ms per request.
const latencyMs = 420;
// GitHub documents at most 100 concurrent requests before the secondary rate limit.
const maxInFlight = 100;
const repos = Array.from({ length: 100 }, (_, i) => `org/repo-${i}`);
const wanted: ReconcileWanted = Object.fromEntries(repos.map((repo) => [repo, [1, 2, 3]]));

function fleet(t: TestContext, forge: FakeForge, config: FleetConfig = fleetDefaults) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const runtime = new FleetRuntime(config, {
    fetchImpl: forge.fetch,
    token: "t",
  });
  const observer = runtime.createObserver(runtime.observerShaper());
  const deps = runtime.reconcileDeps(observer);
  return { runtime, observer, deps };
}

// The pre-#607 path: one forge request per repository, one after another.
async function sequentialMs(t: TestContext): Promise<number> {
  const forge = new FakeForge({ latencyMs, maxInFlight });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const observer = new BatchObserver({ client: new ForgeClient({ fetchImpl: forge.fetch }) });
  const { elapsedMs } = await virtualTime(t, async () => {
    for (const repo of repos)
      await observer.observe(
        [1, 2, 3].map((number) => ({ repo, number })),
        { mode: "board" },
      );
  });
  t.mock.timers.reset();
  assert.equal(forge.calls, 100);
  return elapsedMs;
}

void test("100 cold repositories reconcile within 5 s against the 42 s sequential baseline", async (t) => {
  const baselineMs = await sequentialMs(t);
  const forge = new FakeForge({ latencyMs, maxInFlight });
  const { deps } = fleet(t, forge);
  const { value, elapsedMs } = await virtualTime(t, () => reconcileFleet(deps, wanted, 60_000));
  assert.ok(!value.fallback);
  t.diagnostic(`| path | requests | peak in flight | wall time |`);
  t.diagnostic(`| sequential (before) | 100 | 1 | ${(baselineMs / 1000).toFixed(2)} s |`);
  t.diagnostic(
    `| daemon.fleet.reconcile (after) | ${forge.calls} | ${forge.peakInFlight} | ${(elapsedMs / 1000).toFixed(2)} s |`,
  );
  assert.ok(baselineMs >= 42_000, `baseline ${baselineMs} ms`);
  assert.ok(elapsedMs <= 5_000, `reconcile ${elapsedMs} ms`);
  assert.equal(forge.calls, 100, "one batched request per repository");
  assert.equal(forge.peakInFlight, fleetDefaults.observer.concurrency);
  assert.equal(forge.limited, 0);
  assert.equal(value.telemetry.requests, 100);
  assert.equal(Object.keys(value.states).length, 100);
  assert.deepEqual(value.missing, {});
  assert.equal(value.timedOut, false);
  assert.deepEqual(value.states["org/repo-7"]?.["2"], {
    state: "open",
    ts: new Date(1_000_000 + latencyMs).toISOString(), // first wave answers at 420 ms
    stale: false,
  });
});

void test("counterexample: the previous 8 in flight cannot meet the 5 s bound", async (t) => {
  const forge = new FakeForge({ latencyMs, maxInFlight });
  const slow = resolveFleetConfig({ AO_FLEET_OBSERVER_CONCURRENCY: "8" });
  const { deps } = fleet(t, forge, slow);
  const { elapsedMs } = await virtualTime(t, () => reconcileFleet(deps, wanted, 60_000));
  assert.equal(forge.peakInFlight, 8);
  assert.ok(elapsedMs > 5_000, `reconcile ${elapsedMs} ms`);
});

void test("the deadline answers what finished and reports the rest missing", async (t) => {
  const forge = new FakeForge({ latencyMs, maxInFlight });
  const { deps } = fleet(t, forge);
  const { value, elapsedMs } = await virtualTime(t, () => reconcileFleet(deps, wanted, 1_000));
  assert.ok(!value.fallback);
  assert.equal(value.timedOut, true);
  assert.ok(elapsedMs >= 1_000 && elapsedMs < 1_100, `${elapsedMs} ms`);
  // Two waves of 16 finished by 840 ms; the third lands at 1260 ms.
  assert.equal(Object.keys(value.states).length, 32);
  assert.equal(Object.keys(value.missing).length, 68);
  assert.deepEqual(value.missing["org/repo-99"], [1, 2, 3]);
});

void test("BUSY serves aged board cache while land-check revalidates live", async (t) => {
  let merged = false;
  const forge = new FakeForge({ latencyMs, state: () => (merged ? "MERGED" : "OPEN") });
  const { deps, observer, runtime } = fleet(t, forge);
  const one: ReconcileWanted = { "org/repo-0": [1] };
  const coldAt = Date.now();
  await virtualTime(t, () => reconcileFleet(deps, one, 60_000));
  t.mock.timers.tick(40_000); // past the 30 s fresh TTL, inside the 300 s aged window
  merged = true;
  forge.busy = true;
  const both = { ...one, "org/repo-1": [1] };
  const busy = await virtualTime(t, () => reconcileFleet(deps, both, 60_000));
  assert.ok(!busy.value.fallback);
  const aged = { state: "open", ts: new Date(coldAt + latencyMs).toISOString(), stale: true };
  assert.deepEqual(busy.value.states, { "org/repo-0": { "1": aged } });
  assert.deepEqual(busy.value.missing, { "org/repo-1": [1] });
  assert.equal(forge.limited, 2);
  // Both 429s are measured contention, also the one answered from aged cache.
  const limits = () => ["org/repo-0", "org/repo-1"].map((repo) => runtime.capacity.limit(repo));
  assert.deepEqual(limits(), [2, 2]);
  // While the forge asks to retry later, the board is answered from cache without requests,
  // and those cache answers never shrink (or restore) any repo's slots.
  const calls = forge.calls;
  for (let poll = 0; poll < 2; poll++) {
    const again = await virtualTime(t, () => reconcileFleet(deps, one, 60_000));
    assert.ok(!again.value.fallback);
    assert.equal(again.value.states["org/repo-0"]?.["1"]?.stale, true);
  }
  assert.equal(forge.calls, calls);
  assert.deepEqual(limits(), [2, 2]);
  // land-check never takes the aged answer: it waits out retry-after and reads the forge.
  forge.busy = false;
  const live = await virtualTime(t, () =>
    observer.observe([{ repo: "org/repo-0", number: 1 }], { mode: "land-check" }),
  );
  assert.equal(forge.calls, calls + 1);
  assert.partialDeepStrictEqual(live.value.items, [{ state: "merged", stale: false }]);
  assert.ok(live.elapsedMs >= 60_000 - 1_000, `land-check waited ${live.elapsedMs} ms`);
  // Every forge answer the daemon gets counts, the land-check's too; a fresh one adds a slot.
  assert.deepEqual(limits(), [3, 2]);
  await virtualTime(t, () => reconcileFleet(deps, { "org/repo-1": [1] }, 60_000));
  assert.deepEqual(limits(), [3, 3]);
});

void test("at the deadline unstarted repos are skipped and late answers change no capacity", async (t) => {
  const forge = new FakeForge({ latencyMs: 100 });
  const config = resolveFleetConfig({ AO_FLEET_OBSERVER_CONCURRENCY: "2" });
  const { deps, runtime } = fleet(t, forge, config);
  const six = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`org/r${i}`, [1]]));
  for (const repo of Object.keys(six)) runtime.capacity.observe(repo, true);
  for (const repo of Object.keys(six)) runtime.capacity.observe(repo, true);
  const { value } = await virtualTime(t, () => reconcileFleet(deps, six, 120));
  assert.ok(!value.fallback);
  assert.equal(value.timedOut, true);
  assert.deepEqual(Object.keys(value.states), ["org/r0", "org/r1"]);
  assert.equal(forge.calls, 4, "two waves started by 120 ms");
  t.mock.timers.tick(230); // the two in-flight reads land at 200 ms
  for (let i = 0; i < 8; i++) await setImmediate();
  assert.equal(forge.calls, 4, "nothing starts after the reply");
  // Answers before the reply restore a slot; the two that landed at 200 ms change nothing.
  const limits = Object.keys(six).map((repo) => runtime.capacity.limit(repo));
  assert.deepEqual(limits, [2, 2, 1, 1, 1, 1]);
});

void test("a cache hit in the same millisecond as the call restores no capacity", async (t) => {
  const forge = new FakeForge({ latencyMs: 0 });
  const { deps, runtime } = fleet(t, forge);
  runtime.capacity.observe("org/a", true);
  runtime.capacity.observe("org/a", true);
  await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1] }, 1_000));
  assert.equal(runtime.capacity.limit("org/a"), 2, "the live answer adds one slot back");
  const calls = forge.calls;
  const { elapsedMs } = await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1] }, 1_000));
  assert.equal(elapsedMs, 0, "same millisecond as the cached read");
  assert.equal(forge.calls, calls, "served from the observer cache");
  assert.equal(runtime.capacity.limit("org/a"), 2, "no network answer, no slot back");
});

void test("a hung forge read frees its observer slot at the deadline or the forge timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const forge = new FakeForge({ latencyMs: 10 });
  const hang: typeof fetch = (url, init) =>
    (typeof init?.body === "string" ? init.body : "").includes('name: \\"hung')
      ? new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })
      : forge.fetch(url, init);
  const env = { AO_FLEET_OBSERVER_CONCURRENCY: "2", AO_FLEET_FORGE_TIMEOUT_MS: "1000" };
  const runtime = new FleetRuntime(resolveFleetConfig(env), { fetchImpl: hang, token: "t" });
  const observer = runtime.createObserver(runtime.observerShaper());
  const deps = runtime.reconcileDeps(observer);
  const hung = { "org/hung-a": [1], "org/hung-b": [1] };
  const ok = { "org/ok": [1] };
  const first = (await virtualTime(t, () => reconcileFleet(deps, hung, 50))).value;
  assert.ok(!first.fallback && first.timedOut);
  const next = (await virtualTime(t, () => reconcileFleet(deps, ok, 50))).value;
  assert.ok(!next.fallback && !next.timedOut, "the deadline aborted reads only it waited for");
  assert.equal(forge.calls, 1);
  // A caller without a deadline keeps both reads alive until AO_FLEET_FORGE_TIMEOUT_MS.
  for (const repo of Object.keys(hung))
    void observer.observe([{ repo, number: 1 }], { mode: "land-check" }).catch(() => undefined);
  t.mock.timers.tick(40_000); // past the fresh TTL of org/ok
  const blocked = (await virtualTime(t, () => reconcileFleet(deps, ok, 50))).value;
  assert.ok(!blocked.fallback && blocked.timedOut, "both observer slots hang");
  assert.equal(forge.calls, 1);
  for (let ms = 0; ms < 10_000; ms += 100) {
    t.mock.timers.tick(100);
    for (let i = 0; i < 8; i++) await setImmediate();
  }
  const healthy = (await virtualTime(t, () => reconcileFleet(deps, ok, 1_000))).value;
  assert.ok(!healthy.fallback);
  assert.equal(healthy.timedOut, false);
  assert.deepEqual(Object.keys(healthy.states), ["org/ok"]);
  assert.equal(forge.calls, 2);
});

void test("the deadline drops a read still queued behind retry-after", async (t) => {
  const forge = new FakeForge({ latencyMs: 10, retryAfterS: 2 });
  const { deps } = fleet(t, forge, resolveFleetConfig({ AO_FLEET_FORGE_TIMEOUT_MS: "1000" }));
  forge.busy = true;
  await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1] }, 60_000));
  forge.busy = false;
  const calls = forge.calls;
  const { value } = await virtualTime(t, () => reconcileFleet(deps, { "org/b": [1] }, 100));
  assert.ok(!value.fallback && value.timedOut);
  assert.deepEqual(value.missing, { "org/b": [1] });
  for (let ms = 0; ms < 3_000; ms += 100) {
    t.mock.timers.tick(100);
    for (let i = 0; i < 8; i++) await setImmediate();
  }
  assert.equal(forge.calls, calls, "no request leaves after the reply");
  const later = (await virtualTime(t, () => reconcileFleet(deps, { "org/b": [1] }, 1_000))).value;
  assert.ok(!later.fallback);
  assert.deepEqual(Object.keys(later.states), ["org/b"]);
  assert.equal(forge.calls, calls + 1);
});

void test("coalesced reconciles adjust capacity once per forge answer", async (t) => {
  const forge = new FakeForge({ latencyMs: 100 });
  const { deps, runtime } = fleet(t, forge);
  const one = { "org/a": [1] };
  const both = () => Promise.all([0, 1].map(() => reconcileFleet(deps, one, 120_000)));
  forge.busy = true;
  await virtualTime(t, both);
  assert.equal(forge.calls, 1, "one coalesced request");
  assert.equal(runtime.capacity.limit("org/a"), 2, "one 429 halves the slots once");
  forge.busy = false;
  t.mock.timers.tick(61_000);
  runtime.capacity.observe("org/a", true);
  const [first] = (await virtualTime(t, both)).value;
  assert.ok(first !== undefined && !first.fallback && first.states["org/a"] !== undefined);
  assert.equal(forge.calls, 2, "one coalesced request");
  assert.equal(runtime.capacity.limit("org/a"), 2, "one answer adds one slot back");
});

void test("a 429 answers cached refs stale and leaves only uncached refs missing", async (t) => {
  const forge = new FakeForge({ latencyMs: 10 });
  const { deps, runtime } = fleet(t, forge);
  await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1] }, 1_000));
  t.mock.timers.tick(40_000);
  forge.busy = true;
  const { value } = await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1, 2] }, 1_000));
  assert.ok(!value.fallback);
  assert.equal(forge.limited, 1);
  assert.equal(value.states["org/a"]?.["1"]?.stale, true);
  assert.deepEqual(Object.keys(value.states["org/a"] ?? {}), ["1"]);
  assert.deepEqual(value.missing, { "org/a": [2] });
  assert.equal(runtime.capacity.limit("org/a"), 2, "the 429 behind the aged answer counts");
});

void test("every batch of a repository adjusts capacity", async (t) => {
  const forge = new FakeForge({ latencyMs: 10 });
  const { deps, runtime } = fleet(t, forge);
  runtime.capacity.observe("org/a", true);
  runtime.capacity.observe("org/a", true);
  const refs = Array.from({ length: 51 }, (_, i) => i + 1);
  const { value } = await virtualTime(t, () => reconcileFleet(deps, { "org/a": refs }, 1_000));
  assert.ok(!value.fallback);
  assert.equal(Object.keys(value.states["org/a"] ?? {}).length, 51);
  assert.equal(forge.calls, 2, "two batches of at most 50 refs");
  assert.equal(runtime.capacity.limit("org/a"), 3, "each live answer adds one slot back");
});

// K1/K2 in ~/.local/share/gate-architecture/607-reconcile/cases.md: a batch that answered keeps
// its slot even when a later batch of the same repository is limited, with or without aged cache.
for (const aged of [false, true]) {
  void test(`K${aged ? 2 : 1}: a late 429 after a 200 nets both answers (aged cache: ${aged})`, async (t) => {
    const forge = new FakeForge({ latencyMs: 10 });
    const limited = new FakeForge({ latencyMs: 50 }); // answers after batch 1
    limited.busy = true;
    const late429: typeof fetch = (url, init) =>
      typeof init?.body === "string" && init.body.includes("r51: ")
        ? limited.fetch(url, init)
        : forge.fetch(url, init);
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const runtime = new FleetRuntime(fleetDefaults, { fetchImpl: late429, token: "t" });
    const observer = runtime.createObserver(runtime.observerShaper());
    const refs = Array.from({ length: 51 }, (_, i) => i + 1);
    if (aged) {
      const fetchedAtMs = Date.now() - 40_000; // past the fresh TTL, inside the aged window
      observer.seedCache(
        refs.map((number) => ({ repo: "org/a", number, state: "open", stale: false, fetchedAtMs })),
      );
    }
    runtime.capacity.observe("org/a", true);
    runtime.capacity.observe("org/a", false);
    assert.equal(runtime.capacity.limit("org/a"), 3);
    const deps = runtime.reconcileDeps(observer);
    const { value } = await virtualTime(t, () => reconcileFleet(deps, { "org/a": refs }, 1_000));
    assert.ok(!value.fallback);
    assert.deepEqual([forge.calls, limited.limited], [1, 1], "batch 1 answered 200, batch 2 429");
    assert.equal(value.states["org/a"]?.["51"]?.stale, aged ? true : undefined);
    assert.equal(runtime.capacity.limit("org/a"), 2, "3, +1 for the 200, halved for the 429");
  });
}

// K3 (R5-2): two 429s that land together are two answers, though the first one ends the call.
void test("K3: two simultaneous 429s of one repository halve its slots twice", async (t) => {
  const forge = new FakeForge({ latencyMs: 10 });
  forge.busy = true;
  const { deps, runtime } = fleet(t, forge);
  const refs = Array.from({ length: 51 }, (_, i) => i + 1);
  const { value } = await virtualTime(t, () => reconcileFleet(deps, { "org/a": refs }, 1_000));
  assert.ok(!value.fallback);
  assert.deepEqual([forge.limited, value.telemetry.requests], [2, 2]);
  assert.equal(value.telemetry.rateLimitWaitMs, 120_000);
  assert.equal(runtime.capacity.limit("org/a"), 1, "4, halved twice");
});

// K4 (R5-3): one HTTP request that batch: and live: flights share is one answer.
void test("K4: a request shared by a board and two land-checks counts once", async (t) => {
  const forge = new FakeForge({ latencyMs: 100 });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const runtime = new FleetRuntime(fleetDefaults, { fetchImpl: forge.fetch, token: "t" });
  const shaper = runtime.observerShaper();
  const counted: boolean[] = [];
  const client = new ForgeClient({
    fetchImpl: forge.fetch,
    shaper,
    singleflight: new Singleflight({ freshTtlMs: 60_000 }), // outlives the observer cache
  });
  const observer = new BatchObserver({
    client,
    shaper,
    onForge: (_repo, limited) => counted.push(limited),
  });
  const ref = [{ repo: "org/a", number: 1 }];
  await virtualTime(t, () => observer.observe(ref, { mode: "board" }));
  t.mock.timers.tick(40_000); // the observer cache is past fresh; the client TTL is not
  const before = forge.calls;
  // board and land-check share batch: (a client TTL hit), so land-check goes live: (bypass).
  const first = [ref, ref].map((r, i) => observer.observe(r, { mode: i ? "land-check" : "board" }));
  for (let i = 0; i < 8; i++) await setImmediate();
  t.mock.timers.tick(50); // live: is in flight; a new land-check's batch: joins its request
  const late = observer.observe(ref, { mode: "land-check" });
  await virtualTime(t, () => Promise.all([...first, late]));
  assert.equal(forge.calls - before, 1, "one new HTTP request");
  assert.deepEqual(counted, [false, false], "the first read and the shared one, once each");
});

// A1 review R2 (cases.md P1-P3): one failed batch never drops the repository's other answers.
void test("P1: a 429 for an uncached ref keeps the fresh cached ref", async (t) => {
  const forge = new FakeForge({ latencyMs: 10 });
  const { deps } = fleet(t, forge);
  await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1] }, 1_000));
  forge.busy = true;
  const { value } = await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1, 2] }, 1_000));
  assert.ok(!value.fallback);
  assert.equal(value.states["org/a"]?.["1"]?.stale, false);
  assert.deepEqual(value.missing, { "org/a": [2] });
});

void test("P2: a failed second batch keeps the first batch's 50 answers", async (t) => {
  const forge = new FakeForge({ latencyMs: 10 });
  const fails: typeof fetch = (url, init) =>
    typeof init?.body === "string" && init.body.includes("r51: ")
      ? Promise.reject(new Error("connection reset"))
      : forge.fetch(url, init);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const runtime = new FleetRuntime(fleetDefaults, { fetchImpl: fails, token: "t" });
  const deps = runtime.reconcileDeps(runtime.createObserver(runtime.observerShaper()));
  const refs = Array.from({ length: 51 }, (_, i) => i + 1);
  const { value } = await virtualTime(t, () => reconcileFleet(deps, { "org/a": refs }, 1_000));
  assert.ok(!value.fallback);
  assert.equal(Object.keys(value.states["org/a"] ?? {}).length, 50);
  assert.deepEqual(value.missing, { "org/a": [51] });
});

void test("P3: during a backoff the deadline keeps the aged ref of a repo still waiting", async (t) => {
  const forge = new FakeForge({ latencyMs: 10, retryAfterS: 30 });
  const { deps } = fleet(t, forge);
  await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1] }, 1_000));
  t.mock.timers.tick(40_000); // past fresh, inside the aged window
  forge.busy = true;
  await virtualTime(t, () => reconcileFleet(deps, { "org/b": [1] }, 1_000)); // the backoff starts
  forge.busy = false;
  const { value } = await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1, 2] }, 200));
  assert.ok(!value.fallback && value.timedOut);
  assert.equal(value.states["org/a"]?.["1"]?.stale, true, "the aged answer survives the deadline");
  assert.deepEqual(value.missing, { "org/a": [2] });
});

// A1 review R3 (cases.md P4): the P0 reserve leaves a 1-token bucket nothing for the board, so
// capacity 1 answers fallback without a read (#1515 review F2) and capacity 2 answers a 1-ref board.
void test("P4: a 1-token observer answers fallback, a 2-token one answers a 1-ref board", async (t) => {
  const one = new FakeForge({ latencyMs: 10 });
  const { deps: small } = fleet(t, one, resolveFleetConfig({ AO_FLEET_OBSERVER_CAPACITY: "1" }));
  const { value: fallback } = await virtualTime(t, () =>
    reconcileFleet(small, { "org/a": [1] }, 1_000),
  );
  assert.deepEqual([fallback, one.calls], [{ fallback: true, reason: "observer-capacity" }, 0]);
  t.mock.timers.reset();
  const forge = new FakeForge({ latencyMs: 10 });
  const { deps } = fleet(t, forge, resolveFleetConfig({ AO_FLEET_OBSERVER_CAPACITY: "2" }));
  const { value } = await virtualTime(t, () => reconcileFleet(deps, { "org/a": [1] }, 1_000));
  assert.ok(!value.fallback);
  assert.deepEqual([Object.keys(value.states), forge.calls], [["org/a"], 1]);
});
