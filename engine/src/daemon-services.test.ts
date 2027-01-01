import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { client, isolate } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { DaemonRuntimeServices } from "./daemon-runtime-services.ts";
import { openStateStore } from "./state-store/entry.ts";
import type { WakeupEvent } from "./wakeup/entry.ts";

const etag = {
  cacheKey: "private-representation",
  etag: 'W/"private-validator"',
  body: "private-body",
  fetchedAtMs: 1,
  expiresAtMs: 10,
  updatedAtMs: 2,
};

const ceiling = {
  scopeKey: "private-scope",
  maxEffort: "medium",
  reason: "private-reason",
  source: "private-source",
  recordedAtMs: 1,
  expiresAtMs: 10,
};

function withServices(t: TestContext): DaemonRuntimeServices {
  const services = new DaemonRuntimeServices();
  t.after(() => services.close());
  return services;
}

void test("concurrent lookups share one flight and retry after settlement", async (t) => {
  const services = withServices(t);
  const result = Promise.withResolvers<string>();
  const load = t.mock.fn(() => result.promise);
  const first = services.lookup("private-lookup", load);
  const second = services.lookup("private-lookup", load);
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(load.mock.callCount(), 1);
  assert.deepEqual(services.status().singleflight, { requests: 2, loads: 1, inFlight: 1 });
  result.resolve("private-result");
  assert.deepEqual(await Promise.all([first, second]), ["private-result", "private-result"]);
  const failed = services.lookup("private-lookup", () => {
    throw new Error("failed");
  });
  await assert.rejects(failed, { message: "failed" });
  assert.equal(await services.lookup("private-lookup", () => 3), 3);
  assert.deepEqual(services.status().singleflight, { requests: 4, loads: 3, inFlight: 0 });
});

function wakeup(id: string, atMs: number, opts: Partial<WakeupEvent> = {}): WakeupEvent {
  return { id, atMs, kind: "completion", source: "private", summary: "private", ...opts };
}

void test("wakeup service batches routine events and handles urgent and expected completions", (t) => {
  const services = withServices(t);
  const first = wakeup("first", 100);
  assert.equal(services.recordWakeupEvent(first), undefined);
  assert.equal(services.recordWakeupEvent(first), undefined);
  assert.deepEqual(services.status().wakeup, { pending: 1, groups: 0 });
  assert.equal(services.pollWakeups(20_099), undefined);
  assert.deepEqual(services.pollWakeups(20_100), { events: [first], reason: "expired" });

  const routine = wakeup("routine", 30_000);
  const urgent = wakeup("urgent", 30_001, { kind: "owner" });
  assert.equal(services.recordWakeupEvent(routine), undefined);
  assert.deepEqual(services.recordWakeupEvent(urgent), {
    events: [routine, urgent],
    reason: "urgent",
  });

  services.expectWakeupGroup("expected", ["a", "b"]);
  const a = wakeup("a", 40_000, { expectedGroup: "expected" });
  const b = wakeup("b", 40_001, { expectedGroup: "expected" });
  assert.equal(services.recordWakeupEvent(a), undefined);
  assert.deepEqual(services.status().wakeup, { pending: 1, groups: 1 });
  assert.deepEqual(services.recordWakeupEvent(b), { events: [a, b], reason: "group-complete" });
  assert.deepEqual(services.status().wakeup, { pending: 0, groups: 0 });

  services.expectWakeupGroup("expected", ["a"]);
  assert.ok(services.cancelWakeupGroup("expected"));
  assert.equal(services.recordWakeupEvent(a), undefined);
  assert.deepEqual(services.status().wakeup, { pending: 1, groups: 0 });
});

void test("wakeup state is isolated per targetThreadId", (t) => {
  const services = withServices(t);
  const routineA = wakeup("a1", 100);
  const routineB = wakeup("b1", 100);
  assert.equal(services.recordWakeupEvent(routineA, "t-a"), undefined);
  assert.equal(services.recordWakeupEvent(routineB, "t-b"), undefined);
  assert.equal(services.recordWakeupEvent(wakeup("d1", 100)), undefined);
  services.expectWakeupGroup("g", ["x"], "t-a");
  services.expectWakeupGroup("g", ["y", "z"], "t-b");
  assert.deepEqual(services.status().wakeup, { pending: 3, groups: 2 });

  // Urgent flush on t-a leaves t-b and the default bucket untouched.
  const urgent = wakeup("a2", 101, { kind: "owner" });
  assert.deepEqual(services.recordWakeupEvent(urgent, "t-a"), {
    events: [routineA, urgent],
    reason: "urgent",
  });
  assert.deepEqual(services.status().wakeup, { pending: 2, groups: 2 });

  // The same group name completes on t-a only; t-b still expects it, and cancel is per thread.
  const x = wakeup("x", 102, { expectedGroup: "g" });
  assert.deepEqual(services.recordWakeupEvent(x, "t-a"), { events: [x], reason: "group-complete" });
  assert.equal(services.cancelWakeupGroup("g", "t-a"), false);
  assert.equal(services.cancelWakeupGroup("g"), false);
  assert.deepEqual(services.status().wakeup, { pending: 2, groups: 1 });
  const y = wakeup("y", 103, { expectedGroup: "g" });
  assert.equal(services.recordWakeupEvent(y, "t-b"), undefined);
  assert.deepEqual(services.status().wakeup, { pending: 3, groups: 1 });

  // Expiry only flushes the polled thread.
  assert.equal(services.pollWakeups(100_000, "t-unknown"), undefined);
  assert.deepEqual(services.pollWakeups(20_100, "t-b"), {
    events: [routineB, y],
    reason: "expired",
  });
  assert.deepEqual(services.status().wakeup, { pending: 1, groups: 1 });
  assert.deepEqual(services.pollWakeups(20_100), {
    events: [wakeup("d1", 100)],
    reason: "expired",
  });
  assert.equal(services.cancelWakeupGroup("g", "t-b"), true);
  assert.deepEqual(services.status().wakeup, { pending: 0, groups: 0 });
});

void test("wakeup buckets stay bounded and evict the oldest thread", (t) => {
  const services = withServices(t);
  for (let index = 0; index < 300; index++)
    services.recordWakeupEvent(wakeup("e" + index, index), "thread-" + index);
  assert.deepEqual(services.status().wakeup, { pending: 256, groups: 0 });
  // The oldest thread was evicted; the newest is still pending.
  assert.equal(services.pollWakeups(1_000_000, "thread-0"), undefined);
  assert.equal(services.pollWakeups(1_000_000, "thread-299")?.events.length, 1);
  // A rejected event leaves no empty bucket behind.
  assert.throws(() => services.recordWakeupEvent({ ...wakeup("", 1) }, "bad"), TypeError);
  assert.deepEqual(services.status().wakeup, { pending: 255, groups: 0 });
});

void test("probe service reports TTL, exhaustion, and exponential retry backoff", (t) => {
  const services = withServices(t);
  const key = "private-probe";
  services.recordProbeSuccess(key, "private-value", 1);
  assert.deepEqual(services.status(120_000).ambientProbe, { fresh: 1, stale: 0 });
  assert.deepEqual(services.status(120_001).ambientProbe, { fresh: 0, stale: 1 });
  services.markProbeExhausted(key, 100);
  assert.deepEqual(services.getProbeState(key, 100), {
    status: "stale",
    value: "private-value",
    ageMs: 99,
    shouldRefresh: true,
    reason: "exhaust",
  });
  services.recordProbeFailure(key, new Error("private-error"), 110);
  assert.equal(services.getProbeState(key, 1109).shouldRefresh, false);
  assert.equal(services.getProbeState(key, 1110).shouldRefresh, true);
  services.recordProbeFailure(key, new Error("private-error"), 1110);
  assert.equal(services.getProbeState(key, 3109).shouldRefresh, false);
  assert.equal(services.getProbeState(key, 3110).shouldRefresh, true);
  services.recordProbeSuccess(key, "private-value", 3110);
  assert.deepEqual(services.status(3110).ambientProbe, { fresh: 1, stale: 0 });
});

function assertRecords(services: DaemonRuntimeServices): void {
  assert.deepEqual(services.getEtag(etag.cacheKey, 9), { ...etag, stale: false });
  assert.deepEqual(services.getEtag(etag.cacheKey, 10), { ...etag, stale: true });
  assert.deepEqual(services.getEffortCeiling(ceiling.scopeKey, 9), ceiling);
  assert.equal(services.getEffortCeiling(ceiling.scopeKey, 10), undefined);
  assert.deepEqual(services.listEffortCeilings(9), [ceiling]);
  assert.deepEqual(services.listEffortCeilings(10), []);
}

void test("ETags and effort ceilings persist across restart and the injected store stays open", (t) => {
  const directory = mkdtempSync(tmpdir() + "/ao-daemon-services-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = directory + "/state.sqlite";
  const initial = new DaemonRuntimeServices(undefined, path);
  try {
    initial.putEtag(etag);
    initial.recordEffortCeiling(ceiling);
  } finally {
    initial.close();
  }
  const store = openStateStore(path);
  t.after(() => store.close());
  const restarted = new DaemonRuntimeServices(store);
  assertRecords(restarted);
  assert.equal(restarted.status(9).effortCeilings, 1);
  assert.equal(restarted.status(10).effortCeilings, 0);
  assert.ok(restarted.clearEffortCeiling(ceiling.scopeKey));
  restarted.close();
  assert.throws(() => restarted.listEffortCeilings(9), {
    message: "Daemon runtime services are closed",
  });
  assert.deepEqual(new DaemonRuntimeServices(store).listEffortCeilings(9), []);
});

void test("in-memory records work without persistence and remain private", (t) => {
  const services = withServices(t);
  services.putEtag(etag);
  services.recordEffortCeiling(ceiling);
  services.recordProbeSuccess("private-probe", "private-probe-value", 1);
  services.recordWakeupEvent(wakeup("private-wakeup", 1));
  assertRecords(services);
  assert.equal(services.status(9).effortCeilings, undefined);
  assert.ok(!JSON.stringify(services.status(9)).includes("private"));
  assert.ok(services.clearEffortCeiling(ceiling.scopeKey));
  assert.ok(!services.clearEffortCeiling(ceiling.scopeKey));
  const other = withServices(t);
  assert.equal(other.getEtag(etag.cacheKey, 9), undefined);
  assert.deepEqual(other.listEffortCeilings(9), []);
});

void test("an unavailable optional store keeps runtime services usable", (t) => {
  const directory = mkdtempSync(tmpdir() + "/ao-daemon-degraded-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const services = new DaemonRuntimeServices(undefined, directory + "/missing/state.sqlite");
  t.after(() => services.close());
  services.putEtag(etag);
  services.recordEffortCeiling(ceiling);
  assertRecords(services);
  assert.equal(services.status(9).effortCeilings, undefined);
});

void test("burst shaping preserves a quarter of the bucket for P0", (t) => {
  const services = withServices(t);
  const { burstShaper } = services;
  assert.ok(burstShaper.enqueue({ repo: "routine", priority: "P3", cost: 12, value: 1 }));
  assert.ok(burstShaper.enqueue({ repo: "urgent", priority: "P0", cost: 4, value: 2 }));
  assert.equal(services.status().burstShaper.pending, 2);
  assert.deepEqual(
    burstShaper.drain().map(({ value }) => value),
    [2],
  );
  assert.equal(services.status().burstShaper.pending, 1);
});

void test("autopilot evaluations default off and return advisory decisions", (t) => {
  const services = withServices(t);
  assert.equal(services.evaluatePreBriefReview().action, "wake");
  const input = {
    hasHold: false,
    hasPause: false,
    ambiguous: false,
    verdict: "clean",
    blockingFindings: 0,
    followUpFindings: 0,
    ciGreen: true,
    crossFamilyVerified: true,
    policyAuthorized: true,
    scopeChanged: false,
    mergeConflicts: false,
  };
  assert.equal(services.evaluateCleanLand(input).action, "wake");
  assert.equal(services.evaluateCleanLand({ ...input, mode: "on" }).action, "execute");
});

await test("daemon health preserves legacy fields and exposes only aggregate service data", async (t) => {
  const { dir, start } = isolate(t);
  const path = dir + "/private-state.sqlite";
  process.env.AO_DAEMON_STATE_STORE = path;
  const services = new DaemonRuntimeServices(undefined, path);
  try {
    services.putEtag(etag);
    services.recordEffortCeiling({ ...ceiling, expiresAtMs: Number.MAX_SAFE_INTEGER });
  } finally {
    services.close();
  }
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const { remote } = await client(dir);
  const raw = await remote('{"jsonrpc":"2.0","id":7,"method":"daemon.health"}');
  assert.ok(raw !== undefined && raw !== "");
  assert.ok(!raw.includes("private"));
  const reply = JSON.parse(raw) as {
    jsonrpc: string;
    id: number;
    result: { pid: number; worker_alive: boolean; fallbacks: number; services: unknown };
  };
  assert.equal(reply.jsonrpc, "2.0");
  assert.equal(reply.id, 7);
  assert.equal(reply.result.pid, child.pid);
  assert.equal(reply.result.worker_alive, true);
  assert.equal(reply.result.fallbacks, 0);
  assert.deepEqual(reply.result.services, {
    singleflight: { requests: 0, loads: 0, inFlight: 0 },
    burstShaper: { pending: 0 },
    wakeup: { pending: 0, groups: 0 },
    ambientProbe: { fresh: 0, stale: 0 },
    effortCeilings: 1,
    observer: {
      requests: 0,
      cacheHits: 0,
      staleServed: 0,
      revalidated304: 0,
      rateLimitWaitMs: 0,
      cursor: 0,
    },
  });
});
