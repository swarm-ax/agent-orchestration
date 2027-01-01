import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { client, isolate, query } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";

const etag = {
  cacheKey: "representation",
  etag: 'W/"validator"',
  body: "",
  fetchedAtMs: 1,
  updatedAtMs: 2,
  expiresAtMs: 10,
};
const firstCeiling = {
  scopeKey: "\uE000",
  maxEffort: "medium",
  reason: "budget",
  source: "test",
  recordedAtMs: 1,
  expiresAtMs: 10,
};
const secondCeiling = { ...firstCeiling, scopeKey: "\u{10000}" };
const counters = {
  singleflight: { requests: 0, loads: 0, inFlight: 0 },
  burstShaper: { pending: 0 },
  wakeup: { pending: 0, groups: 0 },
  ambientProbe: { fresh: 0, stale: 0 },
  observer: {
    requests: 0,
    cacheHits: 0,
    staleServed: 0,
    revalidated304: 0,
    rateLimitWaitMs: 0,
    cursor: 0,
  },
};
const request = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: 7, method, params });

type Reply = { id: number | null; jsonrpc: string; result?: unknown; error?: unknown };
type Child = ReturnType<ReturnType<typeof isolate>["start"]>;

async function ready(child: Child) {
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
}

async function stop(child: Child) {
  const closed = once(child, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  child.kill();
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
}

async function fixture(t: TestContext, attach = false) {
  const { dir, start } = isolate(t);
  const state = dir + "/state.sqlite";
  if (attach) process.env.AO_DAEMON_STATE_STORE = state;
  else delete process.env.AO_DAEMON_STATE_STORE;
  const { remote, socketPath, runtimePath } = await client(dir);
  async function raw(frame: unknown) {
    const reply = await remote(JSON.stringify(frame));
    assert.ok(reply !== undefined && reply !== "");
    return reply;
  }
  async function rpc(method: string, params?: unknown): Promise<Reply> {
    const reply = JSON.parse(await raw(request(method, params))) as Reply;
    assert.equal(reply.id, 7);
    assert.equal(reply.jsonrpc, "2.0");
    return reply;
  }
  async function call(method: string, params?: unknown): Promise<unknown> {
    const reply = await rpc(method, params);
    assert.equal(reply.error, undefined, JSON.stringify(reply));
    assert.ok(Object.hasOwn(reply, "result"));
    return reply.result;
  }
  return {
    dir,
    state,
    start,
    socket: socketPath(),
    runtime: runtimePath(socketPath()),
    rpc,
    call,
    raw,
  };
}

type Call = Awaited<ReturnType<typeof fixture>>["call"];

void test("service counters and health use the authenticated HTTP endpoint", async (t) => {
  const { start, socket, runtime, call } = await fixture(t);
  const child = start("60", "0");
  await ready(child);
  assert.equal(lstatSync(socket).mode & 0o777, 0o600);
  assert.equal(lstatSync(runtime).mode & 0o777, 0o600);
  const data = JSON.parse(readFileSync(runtime, "utf8")) as {
    http_url: string;
    engine_version: string;
    token: string;
  };
  const health = await call("daemon.health");
  assert.partialDeepStrictEqual(health, { pid: child.pid, worker_alive: true, services: counters });
  for (const [method, expected] of [
    ["daemon.health", health],
    ["daemon.services.status", counters],
  ] as const) {
    const body = JSON.stringify(request(method));
    const headers = { "X-Orch-Client-Version": data.engine_version };
    const signal = AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS);
    const unauthorized = await fetch(data.http_url, { method: "POST", headers, body, signal });
    assert.equal(unauthorized.status, 403);
    const authorized = await fetch(data.http_url, {
      method: "POST",
      headers: { ...headers, Authorization: "Bearer " + data.token },
      body,
      signal,
    });
    assert.equal(authorized.status, 200);
    assert.deepEqual(await authorized.json(), { jsonrpc: "2.0", id: 7, result: expected });
  }
});

void test("wakeup routes complete groups, cancel expectations, and poll expired batches", async (t) => {
  const { start, call } = await fixture(t);
  await ready(start());
  const event = { id: "a", atMs: 1, kind: "completion", source: "test", summary: "Finished" };
  const expected = { ...event, expectedGroup: "group" };
  assert.deepEqual(await call("daemon.wakeup.expect", { group: "group", ids: ["a"] }), {
    ok: true,
  });
  assert.deepEqual(await call("daemon.wakeup.record", { event: expected }), {
    flushed: true,
    batch: { reason: "group-complete", events: [expected] },
  });
  await call("daemon.wakeup.expect", { group: "group", ids: ["b"] });
  assert.deepEqual(await call("daemon.wakeup.cancel", { group: "group" }), { removed: true });
  assert.deepEqual(await call("daemon.wakeup.cancel", { group: "group" }), { removed: false });
  assert.deepEqual(await call("daemon.wakeup.record", { event }), { flushed: false, batch: null });
  assert.deepEqual(await call("daemon.wakeup.poll", { nowMs: 20_000 }), { batch: null });
  assert.deepEqual(await call("daemon.wakeup.poll", { nowMs: 20_001 }), {
    batch: { reason: "expired", events: [event] },
  });
});

void test("wakeup routes isolate state by targetThreadId", async (t) => {
  const { start, call } = await fixture(t);
  await ready(start());
  const event = { id: "a", atMs: 1, kind: "completion", source: "test", summary: "Finished" };
  const urgent = { ...event, id: "u", kind: "owner" };
  await call("daemon.wakeup.expect", { group: "g", ids: ["x"], targetThreadId: "t-a" });
  await call("daemon.wakeup.expect", { group: "g", ids: ["x"], targetThreadId: "t-b" });
  await call("daemon.wakeup.record", { event, targetThreadId: "t-b" });
  await call("daemon.wakeup.record", { event });
  assert.deepEqual(await call("daemon.wakeup.record", { event: urgent, targetThreadId: "t-a" }), {
    flushed: true,
    batch: { reason: "urgent", events: [urgent] },
  });
  assert.deepEqual(await call("daemon.wakeup.cancel", { group: "g", targetThreadId: "t-a" }), {
    removed: true,
  });
  assert.deepEqual(await call("daemon.wakeup.cancel", { group: "g" }), { removed: false });
  assert.deepEqual(await call("daemon.wakeup.poll", { nowMs: 20_001, targetThreadId: "t-a" }), {
    batch: null,
  });
  assert.deepEqual(await call("daemon.wakeup.poll", { nowMs: 20_001, targetThreadId: "t-b" }), {
    batch: { reason: "expired", events: [event] },
  });
  assert.deepEqual(await call("daemon.wakeup.poll", { nowMs: 20_001 }), {
    batch: { reason: "expired", events: [event] },
  });
  assert.deepEqual(await call("daemon.wakeup.cancel", { group: "g", targetThreadId: "t-b" }), {
    removed: true,
  });
});

void test("wakeup routes reject invalid targetThreadId", async (t) => {
  const { start, rpc } = await fixture(t);
  await ready(start());
  const event = { id: "a", atMs: 1, kind: "completion", source: "test", summary: "Finished" };
  const base = {
    "daemon.wakeup.expect": { group: "g", ids: ["a"] },
    "daemon.wakeup.cancel": { group: "g" },
    "daemon.wakeup.record": { event },
    "daemon.wakeup.poll": { nowMs: 1 },
  } as const;
  for (const [method, params] of Object.entries(base)) {
    for (const targetThreadId of ["", "  ", 7, null, "a\0b", "\ud800"]) {
      const { error, result } = await rpc(method, { ...params, targetThreadId });
      assert.equal(result, undefined);
      assert.partialDeepStrictEqual(error, { code: -32602 });
    }
  }
});

void test("probe routes report successes, exhaustion, and failure backoff", async (t) => {
  const { start, call } = await fixture(t);
  await ready(start());
  const keyed = { key: "probe", nowMs: 1 };
  assert.deepEqual(await call("daemon.probe.state", keyed), {
    status: "missing",
    shouldRefresh: true,
    reason: "missing",
  });
  assert.deepEqual(await call("daemon.probe.record", { ...keyed, ok: true, value: { count: 2 } }), {
    ok: true,
  });
  assert.deepEqual(await call("daemon.probe.state", keyed), {
    status: "fresh",
    shouldRefresh: false,
    value: { count: 2 },
    ageMs: 0,
  });
  assert.deepEqual(await call("daemon.probe.exhaust", keyed), { ok: true });
  assert.partialDeepStrictEqual(await call("daemon.probe.state", keyed), {
    status: "stale",
    shouldRefresh: true,
    reason: "exhaust",
  });
  await call("daemon.probe.record", { ...keyed, ok: false, error: "Unavailable" });
  assert.partialDeepStrictEqual(await call("daemon.probe.state", keyed), { shouldRefresh: false });
  assert.partialDeepStrictEqual(await call("daemon.probe.state", { ...keyed, nowMs: 1001 }), {
    shouldRefresh: true,
  });
});

void test("autopilot returns advisory decisions without invoking the forge", async (t) => {
  const { dir, start, call } = await fixture(t);
  const marker = dir + "/gh.called";
  writeFileSync(dir + "/gh", '#!/bin/sh\ntouch "$0.called"\n', { mode: 0o700 });
  process.env.PATH = dir + ":" + process.env.PATH;
  await ready(start());
  const guards = { hasHold: false, hasPause: false, ambiguous: false };
  const input = {
    ...guards,
    verdict: "clean",
    blockingFindings: 0,
    followUpFindings: 0,
    ciGreen: true,
    crossFamilyVerified: true,
    policyAuthorized: true,
    scopeChanged: false,
    mergeConflicts: false,
    ref: marker,
  };
  const evaluate = (edge: string, params: unknown) =>
    call("daemon.autopilot.evaluate", { edge, input: params });
  assert.partialDeepStrictEqual(await evaluate("pre-brief", {}), { action: "wake" });
  assert.partialDeepStrictEqual(
    await evaluate("pre-brief", { ...guards, mode: "on", handbackReady: true }),
    { action: "run" },
  );
  assert.partialDeepStrictEqual(await evaluate("clean-land", input), { action: "wake" });
  assert.deepEqual(await evaluate("clean-land", { ...input, mode: "on" }), {
    action: "execute",
    steps: ["review-round", "land-check", "complete", "item-update", "retire"],
    digest: "clean-land " + marker + " — Clean review and green CI",
  });
  assert.deepEqual(
    await evaluate("clean-land", {
      ...input,
      mode: "on",
      ciGreen: false,
      ciState: "pending",
      mergeQueueMode: "in-queue",
    }),
    {
      action: "execute",
      steps: ["review-round", "land-check", "complete", "item-update", "retire"],
      digest: "clean-land " + marker + " — Clean review and pending CI in merge queue",
    },
  );
  assert.ok(!existsSync(marker));
  assert.deepEqual(await call("daemon.services.status"), counters);
});

void test("malformed service parameters fail closed and mixed batches still dispatch", async (t) => {
  const { start, rpc, call, raw } = await fixture(t);
  await ready(start());
  for (const [method, params] of [
    ["daemon.services.status", []],
    ["daemon.services.status", { scopeKey: "extra" }],
    ["daemon.wakeup.expect", { group: "group", ids: ["a", false] }],
    ["daemon.wakeup.cancel", { group: "" }],
    ["daemon.wakeup.record", { event: { id: "a", kind: "unexpected" } }],
    ["daemon.wakeup.poll", { nowMs: null }],
    ["daemon.probe.state", { key: "key", nowMs: -1 }],
    ["daemon.probe.exhaust", {}],
    ["daemon.probe.record", { key: "key", ok: "true" }],
    ["daemon.etag.get", { key: 17 }],
    ["daemon.etag.put", { entry: { ...etag, body: null } }],
    ["daemon.effort.get", null],
    ["daemon.effort.list", { nowMs: 1.5 }],
    ["daemon.effort.record", { entry: { ...firstCeiling, expiresAtMs: 1 } }],
    ["daemon.effort.clear", { scopeKey: false }],
    ["daemon.autopilot.evaluate", { edge: "clean-land", input: { policyAuthorized: "true" } }],
    ["daemon.autopilot.evaluate", { edge: "clean-land", input: { ciState: "unknown" } }],
    ["daemon.autopilot.evaluate", { edge: "clean-land", input: { mergeQueueMode: "invalid" } }],
    ["daemon.autopilot.evaluate", { edge: "clean-land", input: { crossFamilyVerified: "true" } }],
    ["daemon.autopilot.evaluate", { edge: "pre-brief", input: { ciGreen: true } }],
    ["daemon.autopilot.evaluate", { edge: "unknown", input: {} }],
    ["daemon.autopilot.evaluate", { edge: "pre-brief" }],
  ] as const) {
    const { error, result } = await rpc(method, params);
    assert.equal(result, undefined);
    assert.partialDeepStrictEqual(error, { code: -32602 });
    assert.ok(typeof (error as { message: unknown }).message === "string");
    assert.ok(!JSON.stringify(error).includes("\\n"));
  }
  const batch = JSON.parse(
    await raw([
      { jsonrpc: "2.0", method: "daemon.wakeup.expect", params: { group: "g", ids: ["a"] } },
      { ...request("daemon.services.status"), id: 1 },
      { ...request("daemon.services.status"), id: {} },
      JSON.parse(query(2)) as unknown,
    ]),
  ) as Reply[];
  assert.deepEqual(
    batch.map(({ id }) => id),
    [1, null, 2],
  );
  assert.deepEqual(batch[0]?.result, { ...counters, wakeup: { pending: 0, groups: 1 } });
  assert.partialDeepStrictEqual(batch[1]?.error, { code: -32600 });
  assert.ok(Object.hasOwn(batch[2] ?? {}, "result"));
  assert.deepEqual(await call("daemon.wakeup.cancel", { group: "g" }), { removed: true });
  assert.deepEqual(await call("daemon.services.status"), counters);
});

void test("forge observer cursor and overlap routes enforce W2-23 envelopes with zero extra API calls", async (t) => {
  const { start, call } = await fixture(t);
  await ready(start());
  assert.deepEqual(await call("daemon.forge.cursor.get", {}), { cursor: 0, entry: null });
  const advanced = await call("daemon.forge.cursor.advance", {
    repo: "org/app",
    number: 12,
    state: "open",
    headRefOid: "sha1",
    runId: "run1",
    attempt: 1,
    atMs: 500,
  });
  assert.partialDeepStrictEqual(advanced, {
    changed: true,
    cursor: 1,
    envelope: {
      cursor: 1,
      key: JSON.stringify(["org/app", 12, "sha1", "run1", 1]),
      state: "open",
      requiresResponse: false,
      requestsWork: false,
    },
  });
  const duplicate = await call("daemon.forge.cursor.advance", {
    repo: "org/app",
    number: 12,
    state: "open",
    headRefOid: "sha1",
    runId: "run1",
    attempt: 1,
    atMs: 600,
  });
  assert.deepEqual(duplicate, { changed: false, cursor: 1, envelope: null });
  assert.partialDeepStrictEqual(
    await call("daemon.forge.cursor.get", {
      key: JSON.stringify(["org/app", 12, "sha1", "run1", 1]),
    }),
    {
      cursor: 1,
      entry: {
        repo: "org/app",
        number: 12,
        state: "open",
        requiresResponse: false,
        requestsWork: false,
      },
    },
  );
  assert.deepEqual(
    await call("daemon.forge.seed", {
      entries: [
        { repo: "org/app", number: 1, state: "open", files: ["src/a.ts"] },
        { repo: "org/app", number: 2, state: "open", files: ["./src/a.ts"], filesTruncated: true },
        { repo: "org/app", number: 3, state: "merged", files: ["src/a.ts"] },
      ],
      fetchedAtMs: 500,
    }),
    { seeded: 3 },
  );
  assert.deepEqual(await call("daemon.forge.overlap", { repo: "org/app" }), {
    overlaps: [{ repo: "org/app", file: "src/a.ts", pullRequests: [1, 2] }],
    incomplete: true,
    truncatedPullRequests: [{ repo: "org/app", number: 2 }],
    renamesUnknownPullRequests: [],
    apiCalls: 0,
  });
  assert.deepEqual(await call("daemon.services.status"), {
    ...counters,
    observer: { ...counters.observer, cursor: 1 },
  });
});

const transition = (n: number) => ({
  cursor: n,
  key: JSON.stringify(["org/app", n, null, null, null]),
  repo: "org/app",
  number: n,
  state: "merged",
  previousState: "open",
  atMs: n,
  requiresResponse: false,
  requestsWork: false,
});

void test("fleet digest route caps at five per day, dedups, and never pushes non-breaking releases", async (t) => {
  const { start, call, rpc } = await fixture(t);
  await ready(start());
  const envelopes = Array.from({ length: 8 }, (_, i) => transition(i + 1));
  const release = { repo: "org/app", version: "v1.0.0", breaking: false, atMs: 99 };
  const policyReuses = [{ id: "p1", policy: "reuse", atMs: 1 }];
  const first = (await call("daemon.fleet.digest", { envelopes, policyReuses, nowMs: 5 })) as {
    items: { atMs: number }[];
    suppressed: number;
    cap: number;
    policyReuses: unknown[];
  };
  assert.deepEqual([first.cap, first.items.length, first.suppressed], [5, 5, 3]);
  assert.deepEqual(
    first.items.map((item) => item.atMs),
    [1, 2, 3, 4, 5],
  );
  assert.equal(first.policyReuses.length, 1);
  const again = (await call("daemon.fleet.digest", {
    envelopes,
    releases: [release],
    nowMs: 6,
  })) as {
    items: unknown[];
    pushNotices: unknown[];
  };
  assert.deepEqual([again.items.length, again.pushNotices.length], [0, 0]);
  for (const params of [
    { envelopes: [{ ...transition(1), requiresResponse: true }] },
    { envelopes: Array.from({ length: 257 }, (_, i) => transition(i + 1)) },
    { releases: [{ repo: "org/app", version: "v1", breaking: "no", atMs: 1 }] },
    { scope: [""] },
    { unknown: true },
  ])
    assert.partialDeepStrictEqual((await rpc("daemon.fleet.digest", params)).error, {
      code: -32602,
    });
});

void test("fleet schedule route is a stable per-key slot after nowMs", async (t) => {
  const { start, call, rpc } = await fixture(t);
  await ready(start());
  const ask = (key: string, nowMs: number) =>
    call("daemon.fleet.schedule", { key, intervalMs: 3_600_000, nowMs }) as Promise<{
      nextAtMs: number;
    }>;
  const a = await ask("org/a", 0);
  assert.deepEqual(await ask("org/a", 0), a);
  assert.ok(a.nextAtMs > 0 && a.nextAtMs <= 3_600_000);
  assert.notEqual((await ask("org/b", 0)).nextAtMs, a.nextAtMs);
  assert.equal((await ask("org/a", a.nextAtMs)).nextAtMs, a.nextAtMs + 3_600_000);
  assert.partialDeepStrictEqual((await rpc("daemon.fleet.schedule", { key: "k" })).error, {
    code: -32602,
  });
});

void test("fleet doctor route reports the answering daemon's ownership read-only", async (t) => {
  const { dir, start, call, rpc } = await fixture(t);
  const child = start();
  await ready(child);
  const owner = dir; // the fixture copies the checkout under dir/engine
  const entry = { service: "daemon", ownerWorktree: owner, pid: child.pid };
  assert.deepEqual(await call("daemon.fleet.doctor"), {
    services: [{ ...entry, reusable: true, recommendedAction: "reuse" }],
  });
  assert.deepEqual(await call("daemon.fleet.doctor", { callerWorktree: owner + "/" }), {
    services: [{ ...entry, reusable: true, recommendedAction: "reuse" }],
  });
  assert.deepEqual(await call("daemon.fleet.doctor", { callerWorktree: "/elsewhere" }), {
    services: [{ ...entry, reusable: false, recommendedAction: "ask-user" }],
  });
  assert.deepEqual(await call("daemon.services.status"), counters);
  assert.partialDeepStrictEqual((await rpc("daemon.fleet.doctor", { callerWorktree: "" })).error, {
    code: -32602,
  });
});

async function writeRecords(call: Call) {
  assert.deepEqual(await call("daemon.etag.put", { entry: etag }), { ok: true });
  assert.deepEqual(await call("daemon.effort.record", { entry: secondCeiling }), { ok: true });
  assert.deepEqual(await call("daemon.effort.record", { entry: firstCeiling }), { ok: true });
}

async function checkRecords(call: Call) {
  const key = etag.cacheKey;
  const scopeKey = firstCeiling.scopeKey;
  assert.deepEqual(await call("daemon.etag.get", { key, nowMs: 9 }), { ...etag, stale: false });
  assert.deepEqual(await call("daemon.etag.get", { key, nowMs: 10 }), { ...etag, stale: true });
  assert.deepEqual(await call("daemon.effort.get", { scopeKey, nowMs: 9 }), firstCeiling);
  assert.equal(await call("daemon.effort.get", { scopeKey, nowMs: 10 }), null);
  assert.deepEqual(await call("daemon.effort.list", { nowMs: 9 }), [firstCeiling, secondCeiling]);
  assert.deepEqual(await call("daemon.effort.list", { nowMs: 10 }), []);
  assert.deepEqual(await call("daemon.effort.clear", { scopeKey }), { removed: true });
  assert.deepEqual(await call("daemon.effort.clear", { scopeKey }), { removed: false });
}

void test("ETags and effort ceilings persist across daemon restart", async (t) => {
  const { start, call } = await fixture(t, true);
  const child = start();
  await ready(child);
  await writeRecords(call);
  await stop(child);
  await ready(start());
  await checkRecords(call);
});

void test("ETags and effort ceilings work in memory with the same ordering and expiry", async (t) => {
  const { start, call } = await fixture(t);
  const child = start();
  await ready(child);
  await writeRecords(call);
  await checkRecords(call);
  await stop(child);
  await ready(start());
  assert.equal(await call("daemon.etag.get", { key: etag.cacheKey }), null);
  assert.deepEqual(await call("daemon.effort.list", { nowMs: 9 }), []);
});

void test("busy SQLite open uses memory and retries attachment on later RPCs", async (t) => {
  const { state, start, call } = await fixture(t, true);
  using lock = new DatabaseSync(state);
  lock.exec("BEGIN EXCLUSIVE");
  await ready(start());
  assert.deepEqual(await call("daemon.services.status"), counters);
  assert.equal(await call("daemon.etag.get", { key: etag.cacheKey }), null);
  lock.exec("COMMIT");
  assert.deepEqual(await call("daemon.services.status"), { ...counters, effortCeilings: 0 });
  await writeRecords(call);
  await checkRecords(call);
});
