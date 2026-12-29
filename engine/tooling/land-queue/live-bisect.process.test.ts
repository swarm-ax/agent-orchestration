import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { fixture, job, OOM, RED } from "./coordinator-harness.process.test.ts";
import { DONE, liveFixture } from "./live-harness.process.test.ts";

type Fixture = ReturnType<typeof liveFixture>;
const RUNNING = { status: "in_progress", run_attempt: 1 };
const numbers = (f: Fixture, lane: 0 | 1) => f.active(lane).pulls.map((pull) => pull.number);
const probesOf = (f: Fixture) =>
  f.dispatches.map(({ batchId, inputs }) => [batchId, inputs["lane"], inputs["pr_numbers"]]);
const landRefs = (f: Fixture) => f.refs().filter((ref) => ref.startsWith("land/"));
const assertIdle = (f: Fixture) => {
  assert.deepEqual([f.wal()?.version, f.wal()?.batchId], [1, null]);
  assert.deepEqual(landRefs(f), []);
};
const assertBlameless = (f: Fixture) => {
  assert.deepEqual(f.comments, []);
  assert.deepEqual(f.wal()?.requeueCounts, {});
};

const attach = async (f: Fixture, runId: number, lane: 0 | 1) => {
  const { batchId, prNumbers, bisectDepth } = await f.probe(runId, lane);
  return { lane, batchId, prNumbers, bisectDepth };
};

/** Fails a batch of `count` pulls in run 10 and attaches the left probe (run 11) and the right one (run 12). */
async function split(t: TestContext, count = 4) {
  const f = liveFixture(t);
  for (let number = 1; number <= count; number++) f.open(number);
  await f.plan(10);
  const base = f.tip();
  f.fail(job());
  await f.finalize(10, RED);
  assertIdle(f);
  assert.deepEqual(
    f.dispatches.map(({ inputs }) => inputs["base_sha"]),
    [base, base],
  );
  f.runs.set(11, RUNNING);
  f.runs.set(12, RUNNING);
  const left = await attach(f, 11, 0);
  const right = await attach(f, 12, 1);
  assert.deepEqual([f.wal()?.version, f.lanes()], [2, [0, 1]]);
  return { f, base, left, right };
}

void test("a failed batch of four probes both halves on the same base at once", async (t) => {
  const { f, base } = await split(t);
  assert.deepEqual(probesOf(f), [
    ["n10-1-L", "0", "1,2"],
    ["n10-1-R", "1", "3,4"],
  ]);
  assert.deepEqual(
    [numbers(f, 0), numbers(f, 1)],
    [
      [1, 2],
      [3, 4],
    ],
  );
  assert.deepEqual([f.active(0).baseSha, f.active(1).baseSha], [base, base]);
  assert.deepEqual(landRefs(f), ["land/batch-n10-1-L", "land/batch-n10-1-R"]);
});

void test("the right half attaches first and a normal turn waits for both", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  f.fail(job());
  await f.finalize(10, RED);
  f.runs.set(12, RUNNING);
  await f.probe(12, 1);
  assert.deepEqual([f.wal()?.version, f.lanes()], [2, [1]]);
  f.open(5);
  assert.match((await f.plan(13)).lines.join(), /still runs in 12/u);
  f.runs.set(11, RUNNING);
  await f.probe(11, 0);
  assert.deepEqual(f.lanes(), [0, 1]);
  const before = f.wal();
  assert.match((await f.plan(14)).lines.join(), /still runs in 11; .*still runs in 12/u);
  assert.match((await f.planProbe(15, 1)).lines.join(), /still runs in 12/u);
  assert.deepEqual(f.wal(), before);
});

void test("a green right half lands while the left one runs, then a lone culprit is ejected", async (t) => {
  const { f, base, left, right } = await split(t, 2);
  const [tip, slot] = [f.active(1).candidateSha, f.active(0)];
  assert.match(await f.finalize(12, undefined, right), /^LANDED [0-9a-f]{40}: #2$/mu);
  assert.equal(f.tip(), tip);
  assert.equal(f.tip("main^1"), base);
  assert.deepEqual([f.wal()?.version, f.lanes()], [2, [0]]);
  assert.deepEqual({ ...f.active(0), updatedAt: 0 }, { ...slot, updatedAt: 0 });
  assert.deepEqual(landRefs(f), ["land/batch-n10-1-L"]);
  assert.equal(f.dispatches.length, 2);

  f.open(3, { baseRef: "b1" });
  await f.finalize(11, RED, left);
  assertIdle(f);
  assert.equal(f.tip(), tip);
  assert.deepEqual(f.wal()?.requeueCounts, { [`1:${f.pulls[0]?.headSha}`]: 1 });
  assert.deepEqual(
    f.comments.map(({ pr }) => pr),
    [1, 3],
  );
  assert.deepEqual(f.labelled(), []);
});

void test("two green halves land only the first and replan the second without blame", async (t) => {
  for (const [first, second] of [
    [0, 1],
    [1, 0],
  ] as const) {
    const { f, left, right } = await split(t);
    const [runs, inputs] = [
      [11, 12],
      [left, right],
    ] as const;
    const tip = f.active(first).candidateSha;
    await f.finalize(runs[first], undefined, inputs[first]);
    assert.equal(f.tip(), tip);
    assert.equal(f.dispatches.length, 2);
    const kept = numbers(f, second);
    if (first === 1) f.edit(kept[0] ?? 0, { unresolvedThreadCount: 1 });
    f.forget();
    const log = await f.finalize(runs[second], undefined, inputs[second]);
    assert.match(log, /NOT certifiable[^]*main moved/u);
    assert.equal(f.tip(), tip);
    assert.equal(f.events().filter((e) => /^status|heads\/main$|^unlabel/u.test(e)).length, 0);
    assertIdle(f);
    assertBlameless(f);
    assert.deepEqual(f.labelled(), kept);
    const batchId = `n${runs[second]}-1`;
    assert.deepEqual(f.dispatches.at(-1), { batchId, inputs: { batch_id: batchId } });
    f.edit(kept[0] ?? 0, { unresolvedThreadCount: 0 });
    f.runs.clear();
    await f.plan(20);
    assert.deepEqual([f.active().baseSha, f.wal()?.version], [tip, 1]);
  }
});

void test("a blocker in one half ejects only that pull and spares the other half", async (t) => {
  const { f, left, right } = await split(t);
  f.edit(3, { labels: ["land", "hold"] });
  await f.finalize(12, undefined, right);
  assert.deepEqual(f.lanes(), [0]);
  assert.deepEqual(
    f.comments.map(({ pr }) => pr),
    [3],
  );
  assert.equal(f.dispatches.length, 2);
  assert.match(await f.finalize(11, undefined, left), /LANDED [0-9a-f]{40}: #1, #2/u);
  assert.equal(f.dispatches.length, 3);
  assertIdle(f);
});

void test("a failed half of two yields to its sibling, and the last one bisects again", async (t) => {
  const { f, base, left, right } = await split(t);
  await f.finalize(12, RED, right);
  assert.deepEqual([f.lanes(), f.labelled()], [[0], [1, 2, 3, 4]]);
  assert.equal(f.dispatches.length, 2);
  assertBlameless(f);
  await f.finalize(11, RED, left);
  assertIdle(f);
  assertBlameless(f);
  assert.deepEqual(probesOf(f).slice(2), [
    ["n11-1-L", "0", "1"],
    ["n11-1-R", "1", "2"],
  ]);
  assert.equal(f.dispatches.at(-1)?.inputs["bisect_depth"], "2");
  assert.equal(f.dispatches.at(-1)?.inputs["base_sha"], base);
});

void test("a failed half of two replans when its sibling has already landed", async (t) => {
  const { f, left, right } = await split(t);
  await f.finalize(12, undefined, right);
  await f.finalize(11, RED, left);
  assertIdle(f);
  assertBlameless(f);
  assert.deepEqual(f.labelled(), [1, 2]);
  assert.deepEqual(f.dispatches.at(-1), { batchId: "n11-1", inputs: { batch_id: "n11-1" } });
});

void test("a probe that starts after its sibling landed is invalidated without validation", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  f.fail(job());
  await f.finalize(10, RED);
  await f.finalize(12, undefined, await attach(f, 12, 1));
  const { outputs, lines } = await f.planProbe(11, 0);
  assert.deepEqual(outputs, { has_batch: "false" });
  assert.match(lines.join(), /bisect probe invalidated: main advanced/u);
  assertIdle(f);
});

void test("a stack across the split probes only the prefix", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2, { baseRef: "b1" });
  await f.plan(10);
  f.fail(job());
  assert.doesNotMatch(await f.finalize(10, RED), /in parallel/u);
  assert.deepEqual(probesOf(f), [["n10-1", "0", "1"]]);
  await f.finalize(11, undefined, await attach(f, 11, 0));
  assertIdle(f);
  assert.deepEqual(f.labelled(), [2]);
});

void test("a suffix that cannot be rebuilt on the base probes only the prefix", async (t) => {
  for (const change of [{ labels: [] }, { isDraft: true }, { state: "CLOSED" as const }]) {
    const f = liveFixture(t);
    for (const number of [1, 2, 3, 4]) f.open(number);
    await f.plan(10);
    f.edit(4, change);
    f.fail(job());
    await f.finalize(10, RED);
    assert.deepEqual(probesOf(f), [["n10-1", "0", "1,2"]]);
  }
});

void test("a suffix that conflicts with the base alone probes only the prefix", async (t) => {
  const f = liveFixture(t);
  const { headSha: shared } = f.open(1, { file: "late" });
  f.open(2, { baseRef: "b1" });
  f.edit(2, { baseRef: "main" });
  const base = f.moveMain("late");
  const parents = ["-p", shared, "-p", base];
  const headSha = f.git("commit-tree", `${shared}^{tree}`, ...parents, "-m", "resolve late");
  f.git("update-ref", "refs/heads/b1", headSha);
  f.edit(1, { headSha, body: `<!-- ao-land-head: ${headSha} -->` });
  await f.plan(10);
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [1, 2],
  );
  assert.throws(() => f.git("merge-tree", "--write-tree", base, "b2"));
  f.fail(job());
  await f.finalize(10, RED);
  assert.deepEqual(probesOf(f), [["n10-1", "0", "1"]]);
});

void test("an infrastructure failure changes only its own slot", async (t) => {
  const { f, left, right } = await split(t);
  const slot = f.active(0);
  f.fail(OOM);
  assert.match(await f.finalize(12, RED, right), /^RETRY/u);
  assert.deepEqual([f.active(0).infraRetries, f.active(1).infraRetries], [0, 1]);
  assert.deepEqual(f.dispatches.at(-1), {
    batchId: "n12-1",
    inputs: { batch_id: "n12-1", lane: "1" },
  });
  f.runs.set(12, DONE);
  assert.match((await f.plan(13, { lane: 1 })).lines.join(), /asked run 12 to rerun/u);
  assert.equal(f.events().filter((e) => e === "rerun 12").length, 1);
  assert.match(await f.finalize(12, RED, { ...right, runAttempt: 2 }), /^BACKOFF/u);
  assert.equal(f.active(0).notBeforeMs, undefined);
  assert.ok((f.active(1).notBeforeMs ?? 0) > 0);
  assert.equal(f.dispatches.length, 3);
  assert.deepEqual({ ...f.active(0), updatedAt: 0 }, { ...slot, updatedAt: 0 });
  await f.finalize(11, undefined, left);
  assert.deepEqual(f.lanes(), [1]);
  f.runs.set(12, { status: "completed", run_attempt: 2 });
  f.advance(300_000);
  assert.equal((await f.plan(14)).outputs["batch_id"], "b14");
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [3, 4],
  );
  assertBlameless(f);
});

void test("the next turn settles a landed probe and a crashed one", async (t) => {
  const { f, right } = await split(t);
  const tip = f.active(1).candidateSha;
  let reads = 0;
  f.before.set("openPulls", () => {
    if (++reads > 1) throw new Error("crash");
  });
  await assert.rejects(f.finalize(12, undefined, right), /crash/u);
  f.before.clear();
  assert.equal(f.tip(), tip);
  assert.deepEqual(f.lanes(), [0, 1]);
  f.runs.set(11, DONE);
  f.runs.set(12, DONE);
  const { outputs, lines } = await f.plan(13);
  assert.match(lines.join("\n"), /LANDED [0-9a-f]{40}: #3, #4/u);
  assert.equal(outputs["batch_id"], "b13");
  assert.equal(f.wal()?.version, 1);
  assert.deepEqual([f.active().baseSha, f.active().pulls.map((p) => p.number)], [tip, [1, 2]]);
  assert.deepEqual(landRefs(f), ["land/batch-b13"]);
  assertBlameless(f);
});

void test("a finalize that matches no slot changes nothing", async (t) => {
  const { f, left, right } = await split(t);
  const [before, events] = [f.wal(), f.events()];
  const { candidateSha } = f.active(0);
  for (const over of [
    { ...right, batchId: left.batchId },
    { ...left, candidateSha },
    { ...right, batchId: "b9" },
  ])
    assert.match(await f.finalize(12, undefined, { ...over, runId: 12 }), /no longer active/u);
  assert.deepEqual([f.wal(), f.events()], [before, events]);
});

void test("shadow mode leaves live probes alone", async (t) => {
  const { f } = await split(t, 2);
  const shadow = fixture(t);
  shadow.open(1);
  shadow.run(shadow.bare, "fetch", "-q", f.bare, "refs/ao-queue/state:refs/ao-queue/state");
  const { outputs, lines } = await shadow.plan(20);
  assert.deepEqual(outputs, { has_batch: "false" });
  assert.match(lines.join(), /live bisection probes are still active/u);
});
