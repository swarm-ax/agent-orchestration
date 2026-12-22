// Named rows of the per-ref state machine (#1494 review round 3c, R3C-1, R3C-2, R3C-4): rows
// V1-V19 of ~/.local/share/gate-architecture/607-reconcile/cases-a1b-order.md, "Per-ref state
// machine". observe-model.test.ts checks the same rules over every short sequence and 20 000
// random ones; these rows pin the reviewer's scenarios and the orders no short sequence reaches.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { ObservedItem, ObserveResult, ObserveTarget } from "./batch-observer-query.ts";
import { formatObserverCursorKey } from "./batch-observer.ts";
import { BatchObserver, ForgeClient, Singleflight } from "./entry.ts";

type Answer = { state: "OPEN" | "MERGED"; head: string; files?: readonly string[] } | null;
const live: Answer = { state: "OPEN", head: "live" };
const ticks = async () => {
  for (let i = 0; i < 8; i++) await setImmediate();
};

/** Every read waits until the test answers it by `repo:numbers` (`answer`) or fails it. */
function world(t: TestContext, singleflight?: Singleflight<unknown>, nowMs?: () => number) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const held = new Map<string, (response: Response) => void>();
  const fetchImpl: typeof fetch = (_url, init) => {
    const body = typeof init?.body === "string" ? init.body : "";
    const repo = body.includes('\\"y\\"') ? "y" : "x";
    const numbers = body
      .split("issueOrPullRequest(number: ")
      .slice(1)
      .map((part) => Number.parseInt(part, 10));
    return new Promise((resolve) => held.set(`${repo}:${numbers.join(",")}`, resolve));
  };
  const client = new ForgeClient({ fetchImpl });
  const observer = new BatchObserver({
    client,
    ...(singleflight ? { singleflight } : {}),
    ...(nowMs ? { nowMs } : {}),
  });
  const answer = async (key: string, answers: Record<number, Answer> | "fail") => {
    const respond = held.get(key);
    assert.ok(respond, `read ${key} in flight (held: ${[...held.keys()].join(" ")})`);
    held.delete(key);
    respond(
      answers === "fail"
        ? new Response("{}", { status: 502 })
        : Response.json({
            data: {
              repository: Object.fromEntries(
                Object.entries(answers).map(([n, a]) => [
                  `r${n}`,
                  a && {
                    pullState: a.state,
                    headRefOid: a.head,
                    files: { nodes: (a.files ?? []).map((path) => ({ path })) },
                  },
                ]),
              ),
            },
          }),
    );
    await ticks();
  };
  const seed = (
    number: number,
    state: "open" | "merged",
    ageMs: number,
    files: readonly string[] = [],
  ) =>
    observer.seedCache([
      {
        repo: "org/x",
        number,
        kind: "pull_request",
        state,
        headRefOid: "seed",
        files,
        stale: false,
        fetchedAtMs: Date.now() - ageMs,
      },
    ]);
  const start = (
    targets: ObserveTarget[],
    options: Parameters<BatchObserver["observe"]>[1] = {},
  ) => {
    const box: { got?: ObserveResult | "rejected" } = {};
    observer.observe(targets, options).then(
      (result) => (box.got = result),
      () => (box.got = "rejected"),
    );
    return box;
  };
  return { observer, answer, seed, start };
}
const x = (number: number, meta: Partial<ObserveTarget> = {}) => ({
  repo: "org/x",
  number,
  ...meta,
});
const y = { repo: "org/y", number: 1 };
const show = (got: ObserveResult | "rejected" | undefined) =>
  got === undefined || got === "rejected"
    ? String(got)
    : [
        got.items
          .map((i: ObservedItem) => `${i.repo.slice(4)}${i.number}:${i.state}/${i.headRefOid}`)
          .join(" "),
        got.envelopes
          .map((e) => `${e.state}/${e.headRefOid}:${e.runId}/${e.attempt}#${e.cursor}`)
          .join(" "),
      ].join(" | ");
const knownText = (item: ObservedItem | undefined) =>
  item ? `${item.state}/${item.headRefOid}` : "-";

// V1-V2 (R3C-1): a seed written while a land-check waits for another repo never replaces the
// answer that land-check already got, fresh or past its window; the event is the forge's.
for (const [row, ageMs] of [
  ["V1", 0],
  ["V2", 400_000],
] as const) {
  void test(`${row}: a seed ${ageMs} ms old written between a land-check's answers`, async (t) => {
    const w = world(t);
    const call = w.start([x(1), y], { mode: "land-check" });
    await ticks();
    await w.answer("x:1", { 1: live });
    w.seed(1, "merged", ageMs);
    await w.answer("y:1", { 1: live });
    assert.equal(
      show(call.got),
      "x1:open/live y1:open/live | open/live:undefined/undefined#1 open/live:undefined/undefined#2",
    );
    assert.equal(knownText(w.observer.known("org/x", 1)), "open/live");
    assert.equal(w.observer.cachedPullRequests("org/x")[0]?.headRefOid, "live");
  });
}

// V3 (R3C-1): a seed written after a land-check rejected keeps neither the seed nor an event while
// the forge's absence of the ref is live; the next board reads the ref again.
void test("V3: a seed after a rejected land-check that found the ref absent", async (t) => {
  const w = world(t);
  const call = w.start([x(1), y], { mode: "land-check" });
  await ticks();
  await w.answer("x:1", { 1: null });
  await w.answer("y:1", "fail");
  assert.equal(call.got, "rejected");
  w.seed(1, "merged", 0);
  assert.equal(knownText(w.observer.known("org/x", 1)), "-", "absence hides the seed");
  const board = w.start([x(1)]);
  await ticks();
  await w.answer("x:1", { 1: null });
  assert.equal(show(board.got), " | ");
});

// V4-V5 (R3C-1, the other order): a seed written before the answer yields to it, present or absent,
// and is gone from every reader: the forge answer supersedes it (O7).
for (const [row, answer, want, cached] of [
  ["V4", live, "x1:open/live | open/live:undefined/undefined#1", "live"],
  ["V5", null, " | ", ""],
] as const) {
  void test(`${row}: a seed before a land-check that answers ${answer ? "present" : "absent"}`, async (t) => {
    const w = world(t);
    w.seed(1, "merged", 0);
    const call = w.start([x(1)], { mode: "land-check" });
    await ticks();
    await w.answer("x:1", { 1: answer });
    assert.equal(show(call.got), want);
    const heads = w.observer.cachedPullRequests().map((entry) => entry.headRefOid);
    assert.equal(heads.join(" "), cached);
  });
}

// V6 (O7): once the forge answer is past its window, a seed written after it is what is known.
void test("V6: a seed outlives a forge answer past its window", async (t) => {
  const w = world(t);
  const call = w.start([x(1)], { mode: "land-check" });
  await ticks();
  await w.answer("x:1", { 1: live });
  assert.ok(call.got !== undefined && call.got !== "rejected");
  t.mock.timers.tick(330_000);
  w.seed(1, "merged", 0);
  assert.equal(knownText(w.observer.known("org/x", 1)), "merged/seed");
});

// V7 (R3C-4a): two callers that give only an attempt keep one event each, with their attempt.
void test("V7: two land-checks with only an attempt get one event each", async (t) => {
  const w = world(t);
  const [a, b] = [
    w.start([x(1, { attempt: 1 })], { mode: "land-check" }),
    w.start([x(1, { attempt: 2 })], { mode: "land-check" }),
  ];
  await ticks();
  await w.answer("x:1", { 1: live });
  assert.deepEqual(
    [show(a.got), show(b.got)],
    ["x1:open/live | open/live:undefined/1#1", "x1:open/live | open/live:undefined/2#2"],
  );
});

// V8 (R3C-4b): a board call with a runId that rejects after one answer leaves that answer pending;
// the next board call with the same runId announces it under that runId, once.
void test("V8: a pending answer is announced under the next caller's runId", async (t) => {
  const w = world(t);
  const own = new AbortController();
  const call = w.start([x(1, { runId: "R" }), y], { signal: own.signal });
  await ticks();
  await w.answer("x:1", { 1: live });
  own.abort(new Error("caller left"));
  await ticks();
  assert.equal(call.got, "rejected");
  const retry = w.start([x(1, { runId: "R" })]);
  await ticks();
  assert.equal(show(retry.got), "x1:open/live | open/live:R/undefined#1");
  assert.equal(
    w.observer.getCursor(
      formatObserverCursorKey({ repo: "org/x", number: 1, head: "live", run: "R" }),
    ).entry?.runId,
    "R",
  );
  const again = w.start([x(1, { runId: "R" })]);
  await ticks();
  assert.equal(show(again.got), "x1:open/live | ");
});

// V9 (O6): a read sent before an absence whose order was forgotten never brings the ref back.
void test("V9: an older read answering after the absence it predates was forgotten", async (t) => {
  const w = world(t);
  const older = w.start([x(1), x(2)], { mode: "land-check" }); // read x:1,2, sent first
  await ticks();
  const newer = w.start([x(1)], { mode: "land-check" }); // read x:1, sent second
  await ticks();
  await w.answer("x:1", { 1: null });
  assert.equal(show(newer.got), " | ");
  t.mock.timers.tick(330_000);
  const sweep = w.start([x(3)], { mode: "land-check" }); // any call forgets the absence
  await ticks();
  await w.answer("x:3", { 3: null });
  assert.ok(sweep.got !== undefined);
  await w.answer("x:1,2", { 1: live, 2: live });
  assert.equal(knownText(w.observer.known("org/x", 1)), "-", "the older read is ignored");
  assert.equal(show(older.got), " | ");
});

// V10-V12 (R3C-2): state the observer keeps per ref is bounded by what is live. N land-checks
// with M new absent refs each, all rejected at their deadline, keep M x N order records and no
// announcement; once their window passed, the next call forgets them all. A present answer keeps
// its order, as the cache keeps its value, but no announcement past its window.
for (const [row, answer, after] of [
  ["V10", null, 0],
  ["V11", live, 4 * 50],
] as const) {
  void test(`${row}: 4 rejected land-checks x 50 refs ${answer ? "present" : "absent"}`, async (t) => {
    const w = world(t);
    for (let call = 0; call < 4; call++) {
      const deadline = new AbortController();
      const numbers = Array.from({ length: 50 }, (_, i) => 1 + call * 50 + i);
      const box = w.start([...numbers.map((n) => x(n)), y], {
        mode: "land-check",
        deadline: deadline.signal,
      });
      await ticks();
      for (let i = 0; i < numbers.length; i += 50) {
        const batch = numbers.slice(i, i + 50);
        await w.answer(`x:${batch.join(",")}`, Object.fromEntries(batch.map((n) => [n, answer])));
      }
      deadline.abort(new Error("deadline"));
      await ticks();
      assert.equal(box.got, "rejected");
      assert.equal(
        w.observer.retainedRefs(),
        (call + 1) * 50 * (answer ? 2 : 1),
        `after call ${call + 1}`,
      );
    }
    t.mock.timers.tick(330_000);
    w.start([x(1000)]);
    await ticks();
    assert.equal(w.observer.retainedRefs(), after, "after the window");
  });
}

// V12 (O1): an answer applies once. Reused from the read cache by a board call that then rejects,
// an answer already delivered is not pending again, so a later call served from cache gets no event.
void test("V12: a delivered answer reused by a rejected call is not announced again", async (t) => {
  const w = world(t, new Singleflight<unknown>({ freshTtlMs: 60_000 }));
  const first = w.start([x(1)], { mode: "land-check" });
  await ticks();
  await w.answer("x:1", { 1: live });
  assert.equal(show(first.got), "x1:open/live | open/live:undefined/undefined#1");
  t.mock.timers.tick(40_000); // aged: a board reads it again, and the read cache answers
  const own = new AbortController();
  const reuse = w.start([x(1), y], { signal: own.signal });
  await ticks();
  own.abort(new Error("caller left"));
  await ticks();
  assert.equal(reuse.got, "rejected");
  const later = w.start([x(1, { runId: "C" })], { busy: true }); // served aged, from cache
  await ticks();
  assert.equal(show(later.got), "x1:open/live | ");
});

/** The overlap pairs implied by what known() says of each ref: open refs sharing a file. */
function pairsFromKnown(observer: BatchObserver, numbers: readonly number[]): string {
  const byFile = new Map<string, number[]>();
  for (const number of numbers) {
    const item = observer.known("org/x", number);
    if (item?.state !== "open") continue;
    for (const file of item.files ?? [])
      if (typeof file === "string") byFile.set(file, [...(byFile.get(file) ?? []), number]);
  }
  return [...byFile]
    .filter(([, prs]) => prs.length > 1)
    .map(([file, prs]) => `${file}:${prs.join(",")}`)
    .join(" ");
}
const overlapText = (observer: BatchObserver) =>
  observer
    .detectOverlaps("org/x")
    .overlaps.map((o) => `${o.file}:${o.pullRequests.join(",")}`)
    .join(" ");

// V13-V16 (F1): overlaps read the same per-ref selection as known(), only without its age. A
// forge answer in its window (absent included) hides every seed; past it, a later seed counts.
const old: Answer = { state: "OPEN", head: "live", files: ["old.ts"] };
for (const [row, answer, seedFirst, tickMs, want, listed] of [
  ["V13", old, false, 330_001, "same.ts:1,2", "1:seed 2:seed"],
  ["V14", old, true, 330_001, "", "1:live 2:seed"],
  ["V15", null, false, 0, "", "2:seed"],
  ["V16", null, true, 0, "", "2:seed"],
] as const) {
  const order = seedFirst ? "before" : "after";
  void test(`${row}: overlaps with seeds ${order} ${answer ? "a present" : "an absent"} answer`, async (t) => {
    const w = world(t);
    const seedBoth = () => {
      w.seed(1, "open", 0, ["same.ts"]);
      w.seed(2, "open", 0, ["same.ts"]);
    };
    if (seedFirst) seedBoth();
    const call = w.start([x(1)], { mode: "land-check" });
    await ticks();
    await w.answer("x:1", { 1: answer });
    assert.ok(call.got !== undefined && call.got !== "rejected");
    t.mock.timers.tick(tickMs);
    if (!seedFirst) seedBoth();
    assert.equal(overlapText(w.observer), pairsFromKnown(w.observer, [1, 2]));
    assert.equal(overlapText(w.observer), want);
    const heads = w.observer.cachedPullRequests("org/x").map((e) => `${e.number}:${e.headRefOid}`);
    assert.equal(heads.sort().join(" "), listed);
  });
}

// V19 (F1, the daemon.forge.overlap contract): overlaps need no API call and ignore age. Seeds
// older than the stale window still overlap though known() reports nothing, and an expired
// forge answer with no later seed stays listed.
void test("V19: overlaps keep entries past the stale window", async (t) => {
  const w = world(t);
  w.seed(1, "open", 400_000, ["same.ts"]);
  w.seed(2, "open", 400_000, ["same.ts"]);
  assert.equal(knownText(w.observer.known("org/x", 1)), "-");
  assert.equal(overlapText(w.observer), "same.ts:1,2");
  const call = w.start([x(3)], { mode: "land-check" });
  await ticks();
  await w.answer("x:3", { 3: { ...live, files: ["same.ts"] } });
  assert.ok(call.got !== undefined && call.got !== "rejected");
  t.mock.timers.tick(330_001);
  assert.equal(knownText(w.observer.known("org/x", 3)), "-");
  assert.equal(overlapText(w.observer), "same.ts:1,2 same.ts:1,3 same.ts:2,3");
});

// V17 (F2): a clock that throws once while a call delivers never consumes an event: whichever
// clock call throws, the calls that deliver announce #1 and #2 once each in total.
for (let throwAt = 1; throwAt <= 6; throwAt++) {
  void test(`V17: the clock throws at call ${throwAt} after the answer`, async (t) => {
    let armed = -1;
    const nowMs = () => {
      if (armed >= 0 && ++armed === throwAt) throw new Error("clock");
      return Date.now();
    };
    const w = world(t, undefined, nowMs);
    const calls = [w.start([x(1), x(2)], { mode: "land-check" })];
    await ticks();
    armed = 0;
    await w.answer("x:1,2", { 1: live, 2: live });
    for (let retry = 0; retry < 2; retry++) {
      calls.push(w.start([x(1), x(2)]));
      await ticks();
    }
    const events = calls.flatMap((call) =>
      call.got === undefined || call.got === "rejected"
        ? []
        : call.got.envelopes.map((e) => e.number),
    );
    assert.deepEqual(
      events.sort((a, b) => a - b),
      [1, 2],
    );
  });
}

// V18 (O7): a forge answer discards every earlier seed, also one dated after it (a caller of
// daemon.forge.seed picks fetchedAtMs), so the seed never returns once the answer's window ends.
void test("V18: a seed dated after the answer it preceded does not return", async (t) => {
  const w = world(t);
  w.seed(1, "merged", -60_000);
  const call = w.start([x(1)], { mode: "land-check" });
  await ticks();
  await w.answer("x:1", { 1: live });
  assert.equal(show(call.got), "x1:open/live | open/live:undefined/undefined#1");
  t.mock.timers.tick(330_001);
  assert.equal(knownText(w.observer.known("org/x", 1)), "-");
});
