import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { FakeForge, virtualTime } from "../../tooling/fake-forge.ts";
import { BatchObserver, ForgeClient } from "../singleflight/entry.ts";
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
  // The cold repo's 429 is measured contention; the aged answer is not.
  const limits = () => ["org/repo-0", "org/repo-1"].map((repo) => runtime.capacity.limit(repo));
  assert.deepEqual(limits(), [4, 2]);
  // While the forge asks to retry later, the board is answered from cache without requests,
  // and those cache answers never shrink (or restore) any repo's slots.
  const calls = forge.calls;
  for (let poll = 0; poll < 2; poll++) {
    const again = await virtualTime(t, () => reconcileFleet(deps, one, 60_000));
    assert.ok(!again.value.fallback);
    assert.equal(again.value.states["org/repo-0"]?.["1"]?.stale, true);
  }
  assert.equal(forge.calls, calls);
  assert.deepEqual(limits(), [4, 2]);
  // land-check never takes the aged answer: it waits out retry-after and reads the forge.
  forge.busy = false;
  const live = await virtualTime(t, () =>
    observer.observe([{ repo: "org/repo-0", number: 1 }], { mode: "land-check" }),
  );
  assert.equal(forge.calls, calls + 1);
  assert.partialDeepStrictEqual(live.value.items, [{ state: "merged", stale: false }]);
  assert.ok(live.elapsedMs >= 60_000 - 1_000, `land-check waited ${live.elapsedMs} ms`);
  // Counterexample: a fresh live answer gives a slot back.
  await virtualTime(t, () => reconcileFleet(deps, { "org/repo-1": [1] }, 60_000));
  assert.deepEqual(limits(), [4, 3]);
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

void test("a hung forge read frees its observer slot after AO_FLEET_FORGE_TIMEOUT_MS", async (t) => {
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
  const deps = runtime.reconcileDeps(runtime.createObserver(runtime.observerShaper()));
  const hung = { "org/hung-a": [1], "org/hung-b": [1] };
  const first = (await virtualTime(t, () => reconcileFleet(deps, hung, 50))).value;
  assert.ok(!first.fallback && first.timedOut);
  const blocked = (await virtualTime(t, () => reconcileFleet(deps, { "org/ok": [1] }, 50))).value;
  assert.ok(!blocked.fallback && blocked.timedOut, "both observer slots hang");
  assert.equal(forge.calls, 0);
  for (let ms = 0; ms < 10_000; ms += 100) {
    t.mock.timers.tick(100);
    for (let i = 0; i < 8; i++) await setImmediate();
  }
  const healthy = (await virtualTime(t, () => reconcileFleet(deps, { "org/ok": [1] }, 1_000)))
    .value;
  assert.ok(!healthy.fallback);
  assert.equal(healthy.timedOut, false);
  assert.deepEqual(Object.keys(healthy.states), ["org/ok"]);
});
