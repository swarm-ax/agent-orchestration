import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { FakeForge } from "../../tooling/tests/fake-forge.ts";
import { DaemonRuntimeServices } from "../daemon-runtime-services.ts";
import { handleServiceRpc } from "../daemon-services-rpc.ts";
import { resolveFleetConfig } from "./config.ts";
import { FleetRuntime, type FleetForge } from "./runtime.ts";

function services(t: TestContext, env: Record<string, string> = {}, forge: FleetForge = {}) {
  const fake = new FakeForge({ latencyMs: 0 });
  const fleet = new FleetRuntime(resolveFleetConfig(env), {
    fetchImpl: fake.fetch,
    token: "t",
    ...forge,
  });
  const instance = new DaemonRuntimeServices(undefined, undefined, fleet);
  t.after(() => instance.close());
  return { instance, fake };
}

async function call(
  instance: DaemonRuntimeServices,
  method: string,
  params?: unknown,
  notify = false,
) {
  const frame = { jsonrpc: "2.0", method, params, ...(notify ? {} : { id: 3 }) };
  const reply = handleServiceRpc(instance, frame);
  assert.ok(reply !== undefined);
  const text = await reply;
  return text === "" ? undefined : (JSON.parse(text) as { result?: unknown; error?: unknown });
}

void test("daemon.fleet.reconcile replies asynchronously with states and missing refs", async (t) => {
  const { instance, fake } = services(t);
  const reply = handleServiceRpc(instance, {
    jsonrpc: "2.0",
    id: 1,
    method: "daemon.fleet.reconcile",
    params: { wanted: { "org/a": [1, 2] }, timeoutMs: 500 },
  });
  assert.ok(reply instanceof Promise, "the forge read is awaited by the daemon");
  const { result } = JSON.parse(await reply) as { result: Record<string, unknown> };
  assert.partialDeepStrictEqual(result, {
    fallback: false,
    states: { "org/a": { "1": { state: "open", stale: false }, "2": { state: "open" } } },
    missing: {},
    timedOut: false,
  });
  assert.equal(fake.calls, 1);
  // Synchronous routes keep replying synchronously.
  assert.equal(
    typeof handleServiceRpc(instance, { jsonrpc: "2.0", id: 2, method: "daemon.services.status" }),
    "string",
  );
});

void test("daemon.fleet.reconcile honors the observer kill switch", async (t) => {
  const { instance, fake } = services(t, { AO_FLEET_OBSERVER: "off" });
  assert.deepEqual(
    (await call(instance, "daemon.fleet.reconcile", { wanted: { "o/r": [1] } }))?.result,
    {
      fallback: true,
      reason: "observer-off",
    },
  );
  assert.equal(fake.calls, 0);
});

void test("daemon.fleet.reconcile rejects unbounded or malformed wanted maps", async (t) => {
  // A 4096 burst admits the 256-repo edge call at once instead of over ~10 s of refill.
  const { instance, fake } = services(t, { AO_FLEET_OBSERVER_CAPACITY: "4096" });
  const big = Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`o/r${i}`, [1]]));
  const many = { "o/r": Array.from({ length: 4097 }, (_, i) => i + 1) };
  for (const params of [
    {},
    { wanted: {} },
    { wanted: big },
    { wanted: many },
    { wanted: { "o/r": [] } },
    { wanted: { "o/r": [0] } },
    { wanted: { "o/r": [2 ** 31] } },
    { wanted: { "o/r": [1.5] } },
    { wanted: { "o/r/x": [1] } },
    { wanted: { repo: [1] } },
    { wanted: { "o/r": [1] }, timeoutMs: 99 },
    { wanted: { "o/r": [1] }, timeoutMs: 60_001 },
    { wanted: { "o/r": [1] }, extra: true },
  ])
    assert.partialDeepStrictEqual((await call(instance, "daemon.fleet.reconcile", params))?.error, {
      code: -32602,
    });
  assert.equal(fake.calls, 0);
  // Counterexample: the largest accepted call.
  const edge = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`o/r${i}`, [i + 1]]));
  const ok = await call(instance, "daemon.fleet.reconcile", { wanted: edge, timeoutMs: 60_000 });
  assert.partialDeepStrictEqual(ok?.result, { fallback: false, missing: {} });
});

void test("an internal reconcile failure replies -32603 and a notification replies nothing", async (t) => {
  const { instance } = services(t);
  t.mock.method(instance.observer, "telemetry", () => {
    throw new Error("secret detail");
  });
  const reply = await call(instance, "daemon.fleet.reconcile", { wanted: { "o/r": [1] } });
  assert.deepEqual(reply?.error, { code: -32603, message: "Daemon service failed" });
  const params = { wanted: { "o/r": [1] } };
  assert.equal(await call(instance, "daemon.fleet.reconcile", params, true), undefined);
});

void test("an async result that cannot be serialized replies -32603", async (t) => {
  const { instance } = services(t);
  const telemetry = instance.observer.telemetry();
  t.mock.method(instance.observer, "telemetry", () => ({ ...telemetry, requests: 1n }));
  const reply = await call(instance, "daemon.fleet.reconcile", { wanted: { "o/r": [1] } });
  assert.deepEqual(reply?.error, { code: -32603, message: "Daemon service failed" });
});

// R1-5 (#1494 review round 1): a repo key follows the observer's rule (splitRepo), so a malformed
// one replies -32602 before any read instead of failing inside the reconcile.
void test("daemon.fleet.reconcile rejects repo keys the observer cannot read", async (t) => {
  const { instance, fake } = services(t);
  const invalid = ["org/", "/repo", "org", "a/b/c", "org/re po", "-org/r", "org-/r", "o--r/r"];
  invalid.push("org/.", "org/..", "org/repö", `${"o".repeat(40)}/r`, `o/${"r".repeat(101)}`);
  const accepted: string[] = [];
  for (const repo of invalid) {
    const reply = await call(instance, "daemon.fleet.reconcile", { wanted: { [repo]: [1] } });
    if ((reply?.error as { code?: number } | undefined)?.code !== -32602) accepted.push(repo);
  }
  assert.deepEqual(accepted, [], "every malformed key replies -32602");
  assert.equal(fake.calls, 0, "no malformed key reaches the forge");
  const valid = ["o/r", "o-r/r.e_p-o", `${"o".repeat(39)}/${"r".repeat(100)}`];
  for (const repo of valid) {
    const reply = await call(instance, "daemon.fleet.reconcile", { wanted: { [repo]: [1] } });
    assert.partialDeepStrictEqual(reply?.result, { fallback: false }, repo);
  }
});

void test("capacity routes claim, queue, release and report", async (t) => {
  const { instance } = services(t, { AO_FLEET_CAPACITY_PER_REPO: "1" });
  const first = (await call(instance, "daemon.fleet.capacity.claim", { agent: "a", repo: "o/r" }))
    ?.result as { claimId: string };
  assert.partialDeepStrictEqual(first, { granted: true, reason: "granted", limit: 1 });
  assert.partialDeepStrictEqual(
    (await call(instance, "daemon.fleet.capacity.claim", { agent: "b", repo: "o/r" }))?.result,
    { granted: false, reason: "repo-full", position: 1 },
  );
  assert.deepEqual((await call(instance, "daemon.fleet.capacity.status"))?.result, {
    enabled: true,
    repos: [{ repo: "o/r", limit: 1, used: 1, waiting: 1 }],
  });
  const released = await call(instance, "daemon.fleet.capacity.release", {
    claimId: first.claimId,
  });
  assert.deepEqual(released?.result, { released: true });
  assert.deepEqual(
    (await call(instance, "daemon.fleet.capacity.release", { claimId: first.claimId }))?.result,
    {
      released: false,
    },
  );
  for (const [method, params] of [
    ["daemon.fleet.capacity.claim", { agent: "", repo: "o/r" }],
    ["daemon.fleet.capacity.claim", { agent: "a" }],
    ["daemon.fleet.capacity.release", {}],
    ["daemon.fleet.capacity.status", { nowMs: -1 }],
  ] as const)
    assert.partialDeepStrictEqual((await call(instance, method, params))?.error, { code: -32602 });
});

void test("capacity kill switch AO_FLEET_CAPACITY=off is reported by status", async (t) => {
  const { instance } = services(t, { AO_FLEET_CAPACITY: "off" });
  assert.partialDeepStrictEqual(
    (await call(instance, "daemon.fleet.capacity.claim", { agent: "a", repo: "o/r" }))?.result,
    { granted: true, reason: "unmanaged", claimId: null },
  );
  assert.deepEqual((await call(instance, "daemon.fleet.capacity.status"))?.result, {
    enabled: false,
    repos: [],
  });
});

// R6 F2 (cases.md L2): only the daemon's clock expires claims; a client cannot send one.
void test("a client-supplied nowMs is rejected and cannot expire another agent's claim", async (t) => {
  const { instance } = services(t, { AO_FLEET_CAPACITY_PER_REPO: "1" });
  const claim = (agent: string) =>
    call(instance, "daemon.fleet.capacity.claim", { agent, repo: "o/r" });
  assert.partialDeepStrictEqual((await claim("a"))?.result, { granted: true });
  const hostile = Date.now() + 601_000;
  for (const [method, params] of [
    ["daemon.fleet.capacity.status", { nowMs: hostile }],
    ["daemon.fleet.capacity.claim", { agent: "b", repo: "o/r", nowMs: hostile }],
  ] as const)
    assert.partialDeepStrictEqual((await call(instance, method, params))?.error, { code: -32602 });
  assert.partialDeepStrictEqual((await claim("b"))?.result, {
    granted: false,
    reason: "repo-full",
  });
});

// A2 r2 F2 (cases.md L8): identifiers are bounded, so retained state and replies stay small.
void test("over-long agent, repo and claim ids are rejected before they are kept", async (t) => {
  const { instance } = services(t);
  const big = "x".repeat(64 * 1024);
  for (const params of [
    { agent: big, repo: "o/r" },
    { agent: "a", repo: `o/${big}` },
    { agent: "a".repeat(201), repo: "o/r" },
    { agent: "a", repo: `o/${"İ".repeat(100)}` }, // 102 characters, 202 once lower-cased
    ...["org/", "/repo", "a/b/c", "org/re po", "-org/r", "org/..", `o/${"r".repeat(101)}`].map(
      (repo) => ({ agent: "a", repo }), // the observer's owner/name rule (#1494 R1-5)
    ),
  ])
    assert.partialDeepStrictEqual(
      (await call(instance, "daemon.fleet.capacity.claim", params))?.error,
      { code: -32602 },
    );
  for (const [method, params] of [
    ["daemon.fleet.capacity.release", { claimId: big }],
    ["daemon.fleet.reconcile", { wanted: { [`o/${big}`]: [1] } }],
  ] as const)
    assert.partialDeepStrictEqual((await call(instance, method, params))?.error, { code: -32602 });
  const edge = (
    await call(instance, "daemon.fleet.capacity.claim", {
      agent: "a".repeat(200),
      repo: `${"o".repeat(39)}/${"r".repeat(100)}`,
    })
  )?.result;
  assert.partialDeepStrictEqual(edge, { granted: true });
  const status = await call(instance, "daemon.fleet.capacity.status");
  assert.ok(JSON.stringify(status).length < 1_000, "nothing over-long was kept");
});
