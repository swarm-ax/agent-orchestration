// Per-requester state against per-forge-data state in BatchObserver (#1494 review round 3b,
// R3B-1..R3B-3): rows U1-U9 of ~/.local/share/gate-architecture/607-reconcile/cases-a1b-order.md,
// "Requester state". The forge's data (state, head, time, presence) is shared and cached; a
// caller's runId, attempt, signal, deadline and outcome are its own. Events are delivered once, to
// a call that returns them: never lost when a call rejects, never repeated on a retry.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { ObserveOptions, ObserveTarget } from "./batch-observer-query.ts";
import { BatchObserver, ForgeClient, Singleflight } from "./entry.ts";

const pr = { pullState: "OPEN", headRefOid: "sha", files: { nodes: [] } };
const ok = () =>
  new Response(JSON.stringify({ data: { repository: { r1: pr } } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
const ticks = async () => {
  for (let i = 0; i < 8; i++) await setImmediate();
};
const x = { repo: "org/x", number: 1 };
const y = { repo: "org/y", number: 1 };

/** org/x answers at once; org/y waits for `failY()` (a 502). */
function setup(t: TestContext, singleflight?: Singleflight<unknown>) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  let failY = (): void => undefined;
  const fetchImpl: typeof fetch = (_url, init) => {
    if (typeof init?.body === "string" && init.body.includes('\\"y\\"'))
      return new Promise((resolve) => (failY = () => resolve(new Response("{}", { status: 502 }))));
    return Promise.resolve(ok());
  };
  const client = new ForgeClient({ fetchImpl });
  const observer = new BatchObserver({ client, ...(singleflight ? { singleflight } : {}) });
  const events = async (targets: readonly ObserveTarget[], options: ObserveOptions) =>
    (await observer.observe(targets, options)).envelopes.map((e) => `${e.runId}/${e.attempt}`);
  return { observer, events, failY: () => failY() };
}
const meta = (item: { runId?: string | undefined; attempt?: number | undefined } | undefined) =>
  `${item?.runId}/${item?.attempt}`;

// U1-U3 (R3B-1): callers sharing one read each get their own run metadata, omitted stays omitted,
// and each gets its own event; callers with the same metadata share one event.
for (const [row, a, b, want] of [
  ["U1", { runId: "A" }, { runId: "B", attempt: 2 }, ["A/undefined", "B/2"]],
  ["U2", { runId: "A", attempt: 1 }, {}, ["A/1", "undefined/undefined"]],
  ["U3", {}, {}, ["undefined/undefined", "undefined/undefined"]],
] as const) {
  void test(`${row}: two land-checks share a read with metadata ${meta(a)} and ${meta(b)}`, async (t) => {
    const { observer } = setup(t);
    const [resA, resB] = await Promise.all(
      [a, b].map((m) => observer.observe([{ ...x, ...m }], { mode: "land-check" })),
    );
    assert.deepEqual([meta(resA?.items[0]), meta(resB?.items[0])], want, "items");
    const got = [...(resA?.envelopes ?? []), ...(resB?.envelopes ?? [])].map(meta);
    assert.deepEqual(got, row === "U3" ? [want[0]] : want, "one event per caller key");
  });
}

// U4-U6 (R3B-2): a call that rejects after one of its reads answered keeps the answer (O4) but
// returns no event and moves no cursor; the next call that delivers the ref gets it once.
for (const [row, how, retry] of [
  ["U4", "land-check, its other read fails", "land-check"],
  ["U5", "land-check, its other read fails", "board"],
  ["U6", "board, its own signal aborts", "board"],
] as const) {
  void test(`${row}: ${how}; a ${retry} retry gets the event once`, async (t) => {
    const { observer, events, failY } = setup(t);
    const own = new AbortController();
    const mode = how.startsWith("board") ? "board" : "land-check";
    const call = observer.observe([x, y], { mode, signal: own.signal });
    const settled = call.then(
      () => "resolved",
      () => "rejected",
    );
    await ticks(); // org/x answered, org/y in flight
    if (row === "U6") own.abort(new Error("caller left"));
    else failY();
    assert.equal(await settled, "rejected");
    assert.equal(observer.known(x.repo, x.number)?.state, "open", "the answer is kept (O4)");
    assert.deepEqual([observer.getCursor().cursor, observer.telemetry().emittedEnvelopes], [0, 0]);
    assert.deepEqual(await events([x], { mode: retry }), ["undefined/undefined"], "first retry");
    assert.deepEqual(await events([x], { mode: retry }), [], "second retry");
    assert.equal(observer.getCursor().cursor, 1);
  });
}

// U7 (joiner after the answer): a later board call served from cache gets its own metadata and no
// event, the answer having been delivered already.
void test("U7: a board call after a delivered answer gets its own metadata and no event", async (t) => {
  const { observer, events } = setup(t);
  assert.deepEqual(await events([{ ...x, runId: "A" }], { mode: "land-check" }), ["A/undefined"]);
  const later = await observer.observe([{ ...x, attempt: 3 }], {});
  assert.deepEqual([meta(later.items[0]), later.envelopes.length], ["undefined/3", 0]);
  assert.equal(
    meta(observer.known(x.repo, x.number)),
    "undefined/undefined",
    "known() is forge data",
  );
});

// U8 (seeded data): the cache holds forge data only; a seed's run metadata is never delivered,
// and a seed is never an event.
void test("U8: a seeded entry is delivered with the caller's metadata only, without an event", async (t) => {
  const { observer } = setup(t);
  const seed = {
    ...x,
    state: "open" as const,
    stale: false,
    fetchedAtMs: Date.now(),
    runId: "S",
    attempt: 9,
  };
  observer.seedCache([seed]);
  const got = await observer.observe([x], {});
  assert.deepEqual([meta(got.items[0]), got.envelopes.length], ["undefined/undefined", 0]);
  assert.equal(
    meta(observer.known(x.repo, x.number)),
    "undefined/undefined",
    "known() is forge data",
  );
});

// U9 (R3B-3, O4): an answer is recorded even when the board's deadline expires between the read's
// answer and the call's reaction to it.
void test("U9: a deadline that expires right after the read answered keeps the answer", async (t) => {
  const singleflight = new Singleflight<unknown>();
  const { observer } = setup(t, singleflight);
  const deadline = new AbortController();
  const call = observer.observe([x], { deadline: deadline.signal });
  void singleflight.inflight("batch:org/x:1")?.then(() => deadline.abort(new Error("deadline")));
  const { items } = await call;
  assert.deepEqual([items.length, observer.known(x.repo, x.number)?.state], [1, "open"]);
});

// U10 (O1): a seeded entry has no read and yields to any answer, also to one reused from the read
// cache after the seed.
void test("U10: an answer reused from the read cache replaces a later seed", async (t) => {
  const { observer } = setup(t, new Singleflight<unknown>({ freshTtlMs: 60_000 }));
  await observer.observe([x], {}); // read once: open
  const fetchedAtMs = Date.now() - 40_000;
  observer.seedCache([{ ...x, state: "merged", stale: false, fetchedAtMs }]);
  const { items } = await observer.observe([x], {}); // the aged seed is re-read: a reused answer
  assert.deepEqual([items[0]?.state, items[0]?.stale], ["open", false]);
});
