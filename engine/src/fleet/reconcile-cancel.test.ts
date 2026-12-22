// #1515 review round 1: a reconcile stops when its caller leaves or the daemon stops (F1), a
// 1-token observer answers fallback instead of failing the daemon (F2), a finished read leaves no
// forge timer behind (F4), and the bounds the reviewer's surviving mutants loosened.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { DaemonRuntimeServices } from "../daemon-runtime-services.ts";
import { handleServiceRpc } from "../daemon-services-rpc.ts";
import { resolveFleetConfig } from "./config.ts";
import { FleetRuntime } from "./runtime.ts";

type Read = { readonly repo: string; readonly signal: AbortSignal; readonly atMs: number };

/** A forge whose reads of `answering` repos answer at once; every other read hangs until aborted. */
function heldForge(answering: readonly string[] = []) {
  const reads: Read[] = [];
  const fetchImpl: typeof fetch = (_url, init) => {
    const body = typeof init?.body === "string" ? init.body : "";
    const repo = ["a", "b", "c"].find((name) => body.includes(`name: \\"${name}\\"`)) ?? "?";
    const signal = init?.signal ?? new AbortController().signal;
    reads.push({ repo, signal, atMs: Date.now() });
    if (answering.includes(repo)) {
      const node = { pullState: "OPEN", headRefOid: "h", files: { nodes: [] } };
      return Promise.resolve(Response.json({ data: { repository: { r1: node } } }));
    }
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
    });
  };
  return { reads, fetchImpl };
}

function services(t: TestContext, env: Record<string, string>, fetchImpl: typeof fetch) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const fleet = new FleetRuntime(resolveFleetConfig(env), { fetchImpl, token: "t" });
  const instance = new DaemonRuntimeServices(undefined, undefined, fleet);
  t.after(() => instance.close());
  return instance;
}

const frame = (wanted: Record<string, number[]>, timeoutMs?: number) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "daemon.fleet.reconcile",
  params: { wanted, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
});

/** Starts a reconcile through the RPC handler; `box.reply` holds its parsed reply once settled. */
function start(instance: DaemonRuntimeServices, request: unknown, signal?: AbortSignal) {
  const box: { reply?: { result?: Record<string, unknown>; error?: unknown } } = {};
  const reply = handleServiceRpc(instance, request, signal);
  assert.ok(reply !== undefined);
  void Promise.resolve(reply).then(
    (text) => (box.reply = JSON.parse(text) as NonNullable<typeof box.reply>),
  );
  return box;
}

async function advance(t: TestContext, ms: number, step = 10) {
  for (let spent = 0; spent < ms; spent += step) {
    for (let i = 0; i < 4; i++) await setImmediate();
    t.mock.timers.tick(step);
  }
  for (let i = 0; i < 4; i++) await setImmediate();
}

// F1: with one read in flight at a time, a caller that leaves gives the slot to the next caller
// at once, instead of holding it until its own deadline.
void test("a caller that leaves aborts its read and the next caller is answered", async (t) => {
  const forge = heldForge(["b"]);
  const instance = services(t, { AO_FLEET_OBSERVER_CONCURRENCY: "1" }, forge.fetchImpl);
  const left = new AbortController();
  const a = start(instance, frame({ "o/a": [1] }, 2_500), left.signal);
  await advance(t, 350);
  left.abort(new Error("client disconnected"));
  const b = start(instance, frame({ "o/b": [1] }, 300));
  await advance(t, 300);
  assert.equal(forge.reads[0]?.signal.aborted, true, "the leaving caller's read is aborted");
  assert.deepEqual(
    forge.reads.map((read) => `${read.repo}@${read.atMs - 1_000_000}`),
    ["a@0", "b@350"],
  );
  assert.partialDeepStrictEqual(b.reply?.result, {
    fallback: false,
    states: { "o/b": { "1": { state: "open" } } },
    missing: {},
    timedOut: false,
  });
  assert.ok(a.reply !== undefined, "the leaving caller's reconcile settles too");
});

// F1: once its caller left, a reconcile starts no further repository, well before its deadline.
void test("a caller that leaves while repositories are queued sends nothing more", async (t) => {
  const forge = heldForge();
  const instance = services(t, { AO_FLEET_OBSERVER_CONCURRENCY: "1" }, forge.fetchImpl);
  const left = new AbortController();
  start(instance, frame({ "o/a": [1], "o/b": [1], "o/c": [1] }, 2_500), left.signal);
  await advance(t, 100);
  left.abort(new Error("client disconnected"));
  await advance(t, 500);
  assert.deepEqual(
    forge.reads.map((read) => `${read.repo}:${read.signal.aborted}`),
    ["a:true"],
  );
});

// Mutant "the client's timeoutMs is ignored": the reply comes at the caller's 300 ms, not at
// AO_FLEET_RECONCILE_TIMEOUT_MS (4000 by default).
void test("the reply comes at the caller's timeoutMs", async (t) => {
  const forge = heldForge();
  const instance = services(t, {}, forge.fetchImpl);
  const call = start(instance, frame({ "o/a": [1] }, 300));
  await advance(t, 290);
  assert.equal(call.reply === undefined, true);
  await advance(t, 20);
  assert.partialDeepStrictEqual(call.reply?.result, { timedOut: true, missing: { "o/a": [1] } });
});

// Mutants "the transport is bounded by the reconcile deadline" and "init.signal is dropped": each
// forge request is aborted after AO_FLEET_FORGE_TIMEOUT_MS, and the caller's own signal reaches it.
void test("a forge request is aborted after AO_FLEET_FORGE_TIMEOUT_MS", async (t) => {
  const forge = heldForge();
  const instance = services(t, { AO_FLEET_FORGE_TIMEOUT_MS: "1000" }, forge.fetchImpl);
  start(instance, frame({ "o/a": [1] }, 5_000));
  await advance(t, 990);
  const [read] = forge.reads;
  assert.ok(read !== undefined && !read.signal.aborted);
  await advance(t, 20);
  const reason: unknown = read.signal.reason;
  assert.ok(reason instanceof Error && reason.message.includes("after 1000 ms"), String(reason));
});

// F4: a read that finished leaves no forge timer: its signal never aborts afterwards.
void test("a finished forge read clears its timeout", async (t) => {
  const forge = heldForge(["a"]);
  const instance = services(t, {}, forge.fetchImpl);
  const call = start(instance, frame({ "o/a": [1] }, 1_000));
  await advance(t, 10);
  assert.partialDeepStrictEqual(call.reply?.result, { timedOut: false, missing: {} });
  await advance(t, 25_000, 1_000);
  assert.equal(forge.reads[0]?.signal.aborted, false, "no timer fired after the read finished");
});

// F4: a read that failed leaves no forge timer either, whether the forge answered an error, whose
// body the client cancels, or the transport rejected.
for (const [name, outcome] of [
  [
    "an HTTP error",
    () => Promise.resolve(Response.json({ message: "Not Found" }, { status: 404 })),
  ],
  ["a transport error", () => Promise.reject(new TypeError("fetch failed"))],
] as const)
  void test(`a forge read that ends in ${name} clears its timeout`, async (t) => {
    const signals: AbortSignal[] = [];
    const fetchImpl: typeof fetch = (_url, init) => {
      signals.push(init?.signal ?? new AbortController().signal);
      return outcome();
    };
    const call = start(services(t, {}, fetchImpl), frame({ "o/a": [1] }, 1_000));
    await advance(t, 1_100);
    assert.partialDeepStrictEqual(call.reply?.result, { missing: { "o/a": [1] } });
    await advance(t, 25_000, 1_000);
    assert.deepEqual(
      signals.map((signal) => signal.aborted),
      signals.map(() => false),
    );
  });

// F1: a caller that left before its reconcile started gets the reply at once and sends nothing.
void test("a caller that already left sends no read", async (t) => {
  const forge = heldForge(["a"]);
  const call = start(services(t, {}, forge.fetchImpl), frame({ "o/a": [1] }), AbortSignal.abort());
  await advance(t, 10);
  assert.partialDeepStrictEqual(call.reply?.result, { timedOut: true, missing: { "o/a": [1] } });
  assert.equal(forge.reads.length, 0);
});

// Mutant "only the last repository's refs count": 4097 refs over two repositories are too many.
void test("the 4096-ref bound counts every repository", async (t) => {
  const forge = heldForge();
  const instance = services(t, {}, forge.fetchImpl);
  const refs = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const call = start(instance, frame({ "o/a": refs(2048), "o/b": refs(2049) }));
  await advance(t, 10);
  assert.partialDeepStrictEqual(call.reply?.error, { code: -32602 });
  assert.equal(forge.reads.length, 0);
});

// F2: a 1-token observer is a valid setting; its P0 reserve leaves board reads no token, so
// reconcile answers fallback at once instead of queueing a read that can never be sent.
void test("a 1-token observer answers fallback without a read", async (t) => {
  const forge = heldForge(["a"]);
  const instance = services(t, { AO_FLEET_OBSERVER_CAPACITY: "1" }, forge.fetchImpl);
  const call = start(instance, frame({ "o/a": [1] }));
  await advance(t, 10);
  assert.deepEqual(call.reply?.result, { fallback: true, reason: "observer-capacity" });
  assert.equal(forge.reads.length, 0);
});
