// The case table in ~/.local/share/gate-architecture/607-reconcile/cases.md (rows C1-C15, O1-O11).
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { BatchObserver, BurstShaper, buildBatchGraphqlDocument, ForgeClient } from "./entry.ts";
import { Singleflight } from "./singleflight.ts";

const okBody = '{"data":{"ok":1}}';
const prBody = JSON.stringify({
  data: { repository: { r1: { pullState: "OPEN", headRefOid: "sha", files: { nodes: [] } } } },
});

/** A forge whose requests wait until the test releases their headers, then their body. */
function heldForge(text: string) {
  const requests: { signal: AbortSignal | undefined; headers: () => void; body: () => void }[] = [];
  const fetchImpl: typeof fetch = (_url, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined;
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      let open = true;
      let sent = false;
      const body = new ReadableStream<Uint8Array>({ start: (controller) => (stream = controller) });
      signal?.addEventListener("abort", () => {
        reject(new Error("fetch aborted"));
        if (open) stream?.error(new Error("body aborted"));
        open = false;
      });
      requests.push({
        signal,
        headers: () => {
          if (!sent)
            resolve(new Response(body, { headers: { "Content-Type": "application/json" } }));
          sent = true;
        },
        body: () => {
          if (!open) return;
          open = false;
          stream?.enqueue(new TextEncoder().encode(text));
          stream?.close();
        },
      });
    });
  return { requests, fetchImpl };
}

type Outcome = { status: "pending" | "ok" | "error"; value?: unknown; error?: unknown };
/** Tracks a promise in place, so a test can assert it is still pending. */
function watch(promise: Promise<unknown>): Outcome {
  const outcome: Outcome = { status: "pending" };
  promise.then(
    (value) => Object.assign(outcome, { status: "ok", value }),
    (error: unknown) => Object.assign(outcome, { status: "error", error }),
  );
  return outcome;
}

const ticks = async () => {
  for (let i = 0; i < 8; i++) await setImmediate();
};
const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

type Phase = "headers" | "body" | "backoff";
type Row = {
  readonly id: string;
  readonly phase: Phase;
  readonly waiters: readonly ("S" | "N")[];
  readonly leave: readonly number[];
  readonly aborted: boolean;
};
const rows: readonly Row[] = [
  { id: "C1", phase: "headers", waiters: ["S"], leave: [0], aborted: true },
  { id: "C2", phase: "headers", waiters: ["S", "N"], leave: [0], aborted: false },
  { id: "C3", phase: "headers", waiters: ["N", "S"], leave: [1], aborted: false },
  { id: "C4", phase: "headers", waiters: ["S", "S", "S"], leave: [1], aborted: false },
  { id: "C5", phase: "headers", waiters: ["S", "S", "S"], leave: [0, 2, 1], aborted: true },
  { id: "C6", phase: "body", waiters: ["S", "N"], leave: [0], aborted: false },
  { id: "C7", phase: "body", waiters: ["S", "S"], leave: [0, 1], aborted: true },
  { id: "C8", phase: "backoff", waiters: ["S"], leave: [0], aborted: true },
  { id: "C9", phase: "backoff", waiters: ["S", "N"], leave: [0], aborted: false },
];

function client(t: TestContext, text = okBody) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const forge = heldForge(text);
  const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8 });
  return { forge, shaper, client: new ForgeClient({ fetchImpl: forge.fetchImpl, shaper }) };
}
const query = buildBatchGraphqlDocument("acme", "widgets", [1]);
const read = (forge: ForgeClient, signal?: AbortSignal) =>
  forge.graphql({
    repo: "acme/widgets",
    priority: "P0",
    query,
    ...(signal === undefined ? {} : { signal }),
  });

type Setup = ReturnType<typeof client>;

// Each leaver aborts in order and must reject at once with its own reason.
async function leave(
  row: Row,
  api: ForgeClient,
  controllers: (AbortController | undefined)[],
  outcomes: Outcome[],
) {
  let retry: Outcome | undefined;
  for (const [step, index] of row.leave.entries()) {
    const reason = new Error(`leave ${index}`);
    controllers[index]?.abort(reason);
    // R4-4: a retry in the same tick as the abandon must not join the aborted read.
    if (row.aborted && step === row.leave.length - 1) retry = watch(read(api));
    await ticks();
    assert.deepEqual(
      outcomes[index],
      { status: "error", error: reason },
      "the leaver rejects at once",
    );
  }
  return retry;
}

// The shared work: dequeued in backoff, else its request aborted only with its last waiter.
async function checkWork(t: TestContext, row: Row, { forge, shaper }: Setup) {
  if (row.phase !== "backoff") {
    assert.equal(
      forge.requests[0]?.signal?.aborted,
      row.aborted,
      "aborted only with its last waiter",
    );
    return;
  }
  assert.equal(shaper.stats().pending, 1, "an abandoned queued read leaves; only the retry waits");
  t.mock.timers.tick(1_100);
  await ticks();
}

// The stayers resolve from the running read; after an abort, the retry gets a fresh request.
async function checkRest(
  row: Row,
  { forge }: Setup,
  stayers: Outcome[],
  retry: Outcome | undefined,
) {
  const last = row.aborted ? forge.requests.at(-1) : forge.requests[0];
  if (row.aborted)
    assert.equal(forge.requests.length, row.phase === "backoff" ? 1 : 2, "a fresh request");
  last?.headers();
  last?.body();
  await ticks();
  for (const outcome of stayers) assert.equal(outcome.status, "ok");
  for (const outcome of stayers) assert.notEqual(outcome.value, undefined);
  if (row.aborted) assert.equal(retry?.status, "ok");
}

for (const row of rows) {
  void test(`${row.id}: ${row.waiters.join(" ")} in ${row.phase}, leaving ${row.leave.join(", ")}`, async (t) => {
    const setup = client(t);
    const { forge, shaper, client: api } = setup;
    if (row.phase === "backoff") shaper.recordRateLimit(1_000);
    const controllers = row.waiters.map((kind) =>
      kind === "S" ? new AbortController() : undefined,
    );
    const outcomes = controllers.map((controller) => watch(read(api, controller?.signal)));
    await ticks();
    assert.equal(forge.requests.length, row.phase === "backoff" ? 0 : 1);
    if (row.phase === "body") forge.requests[0]?.headers();
    await ticks();
    const retry = await leave(row, api, controllers, outcomes);
    await checkWork(t, row, setup);
    const stayers = outcomes.filter((_outcome, index) => !row.leave.includes(index));
    await checkRest(row, setup, stayers, retry);
    for (const controller of controllers)
      if (controller !== undefined)
        assert.equal(listeners(controller.signal), 0, "no listener is left (C12)");
  });
}

void test("C10: leaving after the read resolved changes nothing", async (t) => {
  const { forge, client: api } = client(t);
  const controller = new AbortController();
  const outcome = watch(read(api, controller.signal));
  await ticks();
  forge.requests[0]?.headers();
  forge.requests[0]?.body();
  await ticks();
  assert.equal(outcome.status, "ok");
  controller.abort(new Error("late"));
  await ticks();
  assert.equal(outcome.status, "ok");
  assert.equal(listeners(controller.signal), 0);
});

void test("C13: an abandoned read that settles late never fills the TTL cache", async () => {
  // R5-1: TTL 30 s; the first read's last reader leaves, a retry is pending, then the first settles.
  const flights = new Singleflight<string>({ freshTtlMs: 30_000 });
  let settleOld = (_value: string) => {};
  const leaving = new AbortController();
  const old = flights.run("k", () => new Promise<string>((settle) => (settleOld = settle)), {
    signal: leaving.signal,
  });
  await ticks();
  leaving.abort(new Error("leave"));
  await assert.rejects(old, { message: "leave" });
  const retry = watch(flights.run("k", () => new Promise<string>(() => {})));
  settleOld("old");
  await ticks();
  const third = watch(flights.run("k", () => "unexpected"));
  await ticks();
  assert.deepEqual([retry.status, third.status], ["pending", "pending"], "joins the retry");
});

void test("C14: a stale-while-revalidate refresh is not ended by the caller served from cache", async (t) => {
  // A1 review R1: S gets the cached value and leaves; N (bypassTtl) waits on the refresh.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const forge = heldForge(okBody);
  const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8 });
  const singleflight = new Singleflight<unknown>({ staleTtlMs: 30_000 });
  const api = new ForgeClient({ fetchImpl: forge.fetchImpl, shaper, singleflight });
  const warm = watch(read(api));
  await ticks();
  forge.requests[0]?.headers();
  forge.requests[0]?.body();
  await ticks();
  assert.equal(warm.status, "ok");
  const controller = new AbortController();
  const s = watch(read(api, controller.signal));
  const n = watch(api.graphql({ repo: "acme/widgets", priority: "P0", query, bypassTtl: true }));
  controller.abort(new Error("S leaves"));
  await ticks();
  assert.equal(forge.requests.length, 2, "one background refresh");
  assert.equal(forge.requests[1]?.signal?.aborted, false, "S never owned the refresh");
  forge.requests[1].headers();
  forge.requests[1].body();
  await ticks();
  assert.equal(n.status, "ok", "N reads the refresh");
  assert.notEqual(s.status, "pending");
});

void test("C15: a background refresh ends when its last real waiter leaves", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const forge = heldForge(okBody);
  const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8 });
  const singleflight = new Singleflight<unknown>({ staleTtlMs: 30_000 });
  const api = new ForgeClient({ fetchImpl: forge.fetchImpl, shaper, singleflight });
  void read(api);
  await ticks();
  forge.requests[0]?.headers();
  forge.requests[0]?.body();
  await ticks();
  const served = await read(api); // stale hit: answered from cache, refresh in the background
  assert.equal(served.fromCache || served.status === 200, true);
  await ticks();
  const controller = new AbortController();
  const n = watch(
    api.graphql({
      repo: "acme/widgets",
      priority: "P0",
      query,
      bypassTtl: true,
      signal: controller.signal,
    }),
  );
  await ticks();
  controller.abort(new Error("N leaves"));
  await ticks();
  assert.equal(n.status, "error");
  assert.equal(forge.requests[1]?.signal?.aborted, true, "its only real waiter left");
});

void test("C11: a pre-aborted signal rejects at once and starts nothing", async (t) => {
  const { forge, shaper, client: api } = client(t);
  const controller = new AbortController();
  const reason = new Error("already");
  controller.abort(reason);
  const outcome = watch(read(api, controller.signal));
  await ticks();
  assert.deepEqual(outcome, { status: "error", error: reason });
  assert.equal(forge.requests.length, 0);
  assert.equal(shaper.stats().pending, 0);
});

function observer(t: TestContext) {
  const { forge, client: api } = client(t, prBody);
  return { forge, observer: new BatchObserver({ client: api }) };
}
const target = [{ repo: "acme/widgets", number: 1 }];

void test("O1: a cancelled land-check rejects at once while another still waits", async (t) => {
  const { forge, observer: obs } = observer(t);
  const controller = new AbortController();
  const first = watch(obs.observe(target, { mode: "land-check", signal: controller.signal }));
  const second = watch(obs.observe(target, { mode: "land-check" }));
  await ticks();
  assert.equal(forge.requests.length, 1, "one shared read");
  const reason = new Error("cancel first");
  controller.abort(reason);
  await ticks();
  assert.deepEqual(
    first,
    { status: "error", error: reason },
    "no wait for a server that never answers",
  );
  assert.equal(second.status, "pending");
  assert.equal(forge.requests[0]?.signal?.aborted, false);
  forge.requests[0].headers();
  forge.requests[0].body();
  await ticks();
  assert.equal(second.status, "ok");
  assert.equal(listeners(controller.signal), 0);
});

void test("O2: when every observer leaves, the read is aborted and a new call starts fresh", async (t) => {
  const { forge, observer: obs } = observer(t);
  const [a, b] = [new AbortController(), new AbortController()];
  const both = [a, b].map((c) =>
    watch(obs.observe(target, { mode: "land-check", signal: c.signal })),
  );
  await ticks();
  a.abort(new Error("a"));
  b.abort(new Error("b"));
  await ticks();
  assert.deepEqual(
    both.map((outcome) => (outcome.error as Error | undefined)?.message),
    ["a", "b"],
  );
  assert.equal(forge.requests[0]?.signal?.aborted, true);
  const retry = watch(obs.observe(target, { mode: "land-check" }));
  await ticks();
  assert.equal(forge.requests.length, 2, "a fresh request");
  forge.requests[1]?.headers();
  forge.requests[1]?.body();
  await ticks();
  assert.equal(retry.status, "ok");
});

void test("O3: one signal reused across 20 calls keeps no listener", async () => {
  let calls = 0;
  const body = JSON.stringify({ data: { repository: { r1: { pullState: "OPEN" } } } });
  const fetchImpl: typeof fetch = () => {
    calls++;
    return Promise.resolve(new Response(body, { headers: { "Content-Type": "application/json" } }));
  };
  const obs = new BatchObserver({ client: new ForgeClient({ fetchImpl }) });
  const controller = new AbortController();
  for (let i = 0; i < 20; i++)
    await obs.observe(target, { mode: "land-check", signal: controller.signal });
  assert.equal(calls, 20);
  assert.equal(listeners(controller.signal), 0);
});

void test("O4: a pre-aborted observe rejects at once and sends nothing", async (t) => {
  const { forge, observer: obs } = observer(t);
  const controller = new AbortController();
  const reason = new Error("already");
  controller.abort(reason);
  const outcome = watch(obs.observe(target, { mode: "land-check", signal: controller.signal }));
  await ticks();
  assert.deepEqual(outcome, { status: "error", error: reason });
  assert.equal(forge.requests.length, 0);
  assert.equal(listeners(controller.signal), 0);
});

// R3-1 (cases.md O5-O9, O11): when the last reader leaves, the key is free in that same
// tick, so a retry started right after gets a new promise and a fresh request.
type ExitRow = {
  readonly id: string;
  readonly phase: "semaphore" | "headers" | "body";
  readonly stay: boolean;
  readonly via: "land-check" | "board" | "board deadline";
};
const exits: readonly ExitRow[] = [
  { id: "O5", phase: "semaphore", stay: false, via: "land-check" },
  { id: "O6", phase: "headers", stay: false, via: "land-check" },
  { id: "O7", phase: "body", stay: false, via: "land-check" },
  { id: "O8", phase: "headers", stay: true, via: "land-check" },
  { id: "O9", phase: "headers", stay: false, via: "board" },
  { id: "O11", phase: "headers", stay: false, via: "board deadline" },
];
const key = "batch:acme/widgets:1";
for (const row of exits) {
  const label = `${row.id}: the last ${row.via} reader leaves in ${row.phase}${row.stay ? ", another stays" : ""}`;
  void test(label, async (t) => {
    const { forge, client: api } = client(t, prBody);
    const sf = new Singleflight<unknown>();
    const obs = new BatchObserver({ client: api, singleflight: sf, maxConcurrency: 1 });
    // The blocker only holds the slot; its answer (alias r1 for ref 9) is not checked.
    if (row.phase === "semaphore")
      void obs.observe([{ repo: "acme/widgets", number: 9 }]).catch(() => undefined);
    await ticks();
    const controller = new AbortController();
    const mode = row.via === "land-check" ? "land-check" : "board";
    const exit =
      row.via === "board deadline"
        ? { deadline: controller.signal }
        : { signal: controller.signal };
    void obs.observe(target, { mode, ...exit }).catch(() => undefined);
    if (row.stay) void obs.observe(target, { mode });
    await ticks();
    if (row.phase === "body") forge.requests[0]?.headers();
    await ticks();
    const before = sf.inflight(key);
    assert.notEqual(before, undefined);
    controller.abort(new Error("stop"));
    assert.equal(sf.inflight(key) === before, row.stay, "freed in the same tick unless one stays");
    const retry = watch(obs.observe(target, { mode }));
    assert.equal(sf.inflight(key) === before, row.stay, "a retry joins only a read someone keeps");
    const fresh = sf.inflight(key);
    await ticks();
    assert.equal(sf.inflight(key), fresh, "the retry's own read is sent, not a cancelled copy");
    const sent = forge.requests.length;
    assert.equal(
      sent,
      row.stay || row.phase === "semaphore" ? 1 : 2,
      "a fresh request unless kept",
    );
    for (const request of forge.requests.slice(sent - 1)) {
      request.headers();
      request.body();
    }
    if (row.phase === "semaphore") {
      forge.requests[0]?.headers();
      forge.requests[0]?.body();
      await ticks();
      forge.requests.at(-1)?.headers();
      forge.requests.at(-1)?.body();
      assert.equal(forge.requests.length, 2, "the abandoned queued read sends nothing");
    }
    await ticks();
    assert.equal(retry.status, "ok");
    const { requests } = obs.telemetry();
    assert.equal(requests, forge.requests.length, "telemetry counts only the requests sent");
  });
}

void test("O10: a failed shared read rejects every land-check waiter with the forge error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let calls = 0;
  const fetchImpl: typeof fetch = () => {
    calls++;
    return Promise.resolve(new Response("{}", { status: 502 }));
  };
  const obs = new BatchObserver({ client: new ForgeClient({ fetchImpl }) });
  const signal = new AbortController().signal;
  const both = [
    watch(obs.observe(target, { mode: "land-check", signal })),
    watch(obs.observe(target, { mode: "land-check" })),
  ];
  await ticks();
  assert.equal(calls, 1, "one shared read");
  for (const outcome of both)
    assert.equal(
      (outcome.error as Error | undefined)?.message,
      "Forge request failed with HTTP 502",
    );
  assert.equal(listeners(signal), 0);
});
