import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

function sealPlans(f: Fixture) {
  const plan = f.deps.steps.planUnjudged;
  const git = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    execFileSync("git", args, {
      cwd: f.repo,
      encoding: "utf8",
      input: "",
      env: { ...process.env, ...env },
    }).trim();
  const identity = { GIT_INDEX_FILE: `${f.repo}/.git/seal-index` };
  for (const role of ["AUTHOR", "COMMITTER"])
    Object.assign(identity, {
      [`GIT_${role}_NAME`]: "t",
      [`GIT_${role}_EMAIL`]: "t@example.test",
    });
  const seals: string[] = [];
  const planUnjudged: typeof plan = (...args) => {
    const batch = plan(...args);
    const marker = `skills/agent-orchestration/engine-changes/${"e".repeat(64)}`;
    const blob = git(["hash-object", "-w", "--stdin"]);
    git(["read-tree", batch.mergeTipSha], identity);
    git(["update-index", "--add", "--cacheinfo", `100644,${blob},${marker}`], identity);
    const tree = git(["write-tree"], identity);
    const tipSha = git(["commit-tree", tree, "-p", batch.mergeTipSha, "-m", "seal"], identity);
    seals.push(tipSha);
    return { ...batch, tipSha };
  };
  f.deps.steps = { ...f.deps.steps, planUnjudged };
  return seals;
}

async function split(t: TestContext, count = 4, prepare: (f: Fixture) => unknown = () => null) {
  const f = liveFixture(t);
  prepare(f);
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

void test("ejects invalid engine marker PRs and plans the healthy engine PR", async (t) => {
  const f = liveFixture(t);
  const markerDir = "skills/agent-orchestration/engine-changes";
  f.deps.sealEnabled = true;
  const readme = `${markerDir}/README.md`;
  const nonEmpty = `${markerDir}/${"a".repeat(64)}`;
  f.open(1, { file: readme });
  f.open(2, { file: nonEmpty });
  const good = f.open(3, { file: "engine/src/native.ts", text: "export {};\n" });
  const { outputs, lines } = await f.plan(10);
  assert.equal(outputs["has_batch"], "true", lines.join("\n"));
  assert.deepEqual(f.labelled(), [3]);
  assert.deepEqual(
    f.active().pulls.map(({ number }) => number),
    [3],
  );
  assert.equal(f.git("rev-parse", `${f.active().candidateSha}^1^2`), good.headSha);
  assert.deepEqual(
    f.comments.map(({ pr }) => pr),
    [1, 2],
  );
  assert.ok(f.comments[0]?.body.includes(readme) === true);
  assert.ok(f.comments[1]?.body.includes(nonEmpty) === true);
});

void test("a sealed batch splits on its pull requests and ejects the culprit alone", async (t) => {
  let seals: string[] = [];
  const { f, base, left, right } = await split(t, 2, (made) => (seals = sealPlans(made)));
  assert.equal(seals.length, 3, "the batch and both probes were sealed");
  const [tip, slot] = [f.active(1).candidateSha, f.active(0)];
  assert.ok(seals.includes(tip) && seals.includes(slot.candidateSha));
  assert.equal(f.git("rev-list", "--count", `${base}..${tip}`), "3");
  assert.match(await f.finalize(12, undefined, right), /^LANDED [0-9a-f]{40}: #2$/mu);
  assert.equal(f.tip(), tip);
  f.fail(job());
  assert.match(await f.finalize(11, RED, left), /#1 ejected/u);
  assert.equal(f.comments.length, 1);
  assert.equal(slot.pulls.length, 1);
  assertIdle(f);
});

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

const pendingOf = (f: Fixture) => {
  const wal = f.wal();
  return wal?.version === 2 ? wal.pendingBisect : undefined;
};
const assertSplitOnMain = (f: Fixture, runId: number, base: string) => {
  assertIdle(f);
  assert.ok(!("pendingBisect" in (f.wal() ?? {})));
  assertBlameless(f);
  const tree = (branch: string) => f.git("merge-tree", "--write-tree", base, branch);
  const pins = { bisect_depth: "2", base_sha: base };
  const id = `n${runId}-1`;
  const [left, right] = [`${id}-L`, `${id}-R`];
  assert.deepEqual(f.dispatches.slice(2), [
    {
      batchId: left,
      inputs: { batch_id: left, lane: "0", pr_numbers: "1", ...pins, probe_tree: tree("b1") },
    },
    {
      batchId: right,
      inputs: { batch_id: right, lane: "1", pr_numbers: "2", ...pins, probe_tree: tree("b2") },
    },
  ]);
};

void test("a half that fails first is split on the new main once its sibling lands", async (t) => {
  const { f, base, left, right } = await split(t);
  f.open(5);
  assert.match(await f.finalize(11, RED, left), /deferred until the sibling probe finishes/u);
  assert.deepEqual([f.lanes(), pendingOf(f)], [[1], { pulls: [1, 2], depth: 1 }]);
  assert.deepEqual(f.labelled(), [1, 2, 3, 4, 5]);
  assert.equal(f.dispatches.length, 2);
  assertBlameless(f);
  assert.match(await f.finalize(12, undefined, right), /LANDED [0-9a-f]{40}: #3, #4/u);
  assert.notEqual(f.tip(), base);
  assertSplitOnMain(f, 12, f.tip());
  f.runs.set(13, RUNNING);
  const culprit = await attach(f, 13, 0);
  const healthy = await attach(f, 14, 1);
  await f.finalize(13, RED, culprit);
  await f.finalize(14, undefined, healthy);
  assert.deepEqual(f.labelled(), [5]);
  assert.deepEqual(
    f.comments.map(({ pr }) => pr),
    [1],
  );
  assert.deepEqual(f.dispatches.at(-1), { batchId: "n14-1", inputs: { batch_id: "n14-1" } });
});

void test("a half that fails after its sibling landed is split on the new main", async (t) => {
  const { f, left, right } = await split(t);
  f.open(5);
  await f.finalize(12, undefined, right);
  assert.equal(f.dispatches.length, 2);
  await f.finalize(11, RED, left);
  assertSplitOnMain(f, 11, f.tip());
  assert.deepEqual(f.labelled(), [1, 2, 5]);
});

void test("a deferred half survives a retry of its sibling and a late probe", async (t) => {
  const { f, left, right } = await split(t);
  await f.finalize(11, RED, left);
  const pending = pendingOf(f);
  f.fail(OOM);
  await f.finalize(12, RED, right);
  assert.deepEqual(pendingOf(f), pending);
  const again = await attach(f, 15, 0);
  assert.deepEqual([f.lanes(), pendingOf(f)], [[0, 1], pending]);
  f.fail(job());
  await f.finalize(15, RED, again);
  assert.deepEqual([f.lanes(), pendingOf(f)], [[1], pending]);
});

void test("a half deferred after a partial withdrawal survives the sibling retry", async (t) => {
  const { f, left, right } = await split(t);
  f.edit(4, { labels: [] });
  f.fail(OOM);
  await f.finalize(12, RED, right);
  f.fail(job());
  await f.finalize(11, RED, left);
  const pending = pendingOf(f);
  f.runs.set(12, { ...DONE, conclusion: "failure" });
  await f.plan(15);
  assert.match(f.events().join("\n"), /^rerun 12$/mu);
  assert.deepEqual(pendingOf(f), pending);
});

void test("withdrawing one pull of a retried sibling keeps the deferred half", async (t) => {
  const { f, left, right } = await split(t);
  await f.finalize(11, RED, left);
  const pending = pendingOf(f);
  f.edit(4, { labels: [] });
  f.fail(OOM);
  assert.match(await f.finalize(12, RED, right), /RETRY/u);
  assert.deepEqual(pendingOf(f), pending);
  f.runs.set(12, { ...DONE, conclusion: "failure" });
  await f.plan(15);
  assert.match(f.events().join("\n"), /^rerun 12$/mu);
  assert.deepEqual(pendingOf(f), pending);
});

void test("a deferred half is split when its sibling ejects a pull instead of landing", async (t) => {
  const { f, base, left, right } = await split(t);
  await f.finalize(11, RED, left);
  f.edit(3, { labels: ["land", "hold"] });
  await f.finalize(12, undefined, right);
  assertIdle(f);
  assert.equal(f.tip(), base);
  assert.deepEqual(
    f.comments.map(({ pr }) => pr),
    [3],
  );
  assert.deepEqual(probesOf(f).slice(2), [
    ["n12-1-L", "0", "1"],
    ["n12-1-R", "1", "2"],
  ]);
});

void test("a deferred half is split when its sibling loses the race to push", async (t) => {
  const { f, left, right } = await split(t);
  await f.finalize(11, RED, left);
  let main = "";
  const post = f.deps.github.postStatus;
  f.deps.github.postStatus = (...args) => {
    main = f.moveMain();
    return post(...args);
  };
  assert.match(await f.finalize(12, undefined, right), /NOT landed: main moved/u);
  assert.equal(f.tip(), main);
  assertSplitOnMain(f, 12, main);
});

void test("a deferred half that cannot be split falls back to the normal queue", async (t) => {
  for (const gone of [{ state: "CLOSED" as const }, { labels: [] }]) {
    const { f, left, right } = await split(t);
    f.open(5);
    await f.finalize(11, RED, left);
    f.edit(1, gone);
    f.edit(2, gone);
    await f.finalize(12, undefined, right);
    assertIdle(f);
    assertBlameless(f);
    assert.deepEqual(f.dispatches.slice(2), [{ batchId: "n12-1", inputs: { batch_id: "n12-1" } }]);
  }
});

void test("a half at the depth cap falls back to the normal queue", async (t) => {
  for (const loserFirst of [true, false]) {
    const { f, left, right } = await split(t);
    const capped = { ...left, bisectDepth: 5 };
    if (loserFirst) await f.finalize(11, RED, capped);
    assert.equal(pendingOf(f), undefined);
    await f.finalize(12, undefined, right);
    if (!loserFirst) await f.finalize(11, RED, capped);
    assertIdle(f);
    assertBlameless(f);
    assert.deepEqual(f.labelled(), [1, 2]);
    const batchId = loserFirst ? "n12-1" : "n11-1";
    assert.deepEqual(f.dispatches.slice(2), [{ batchId, inputs: { batch_id: batchId } }]);
  }
});

void test("the only pull left in a failed half is probed alone on the new main", async (t) => {
  for (const loserFirst of [true, false]) {
    const { f, left, right } = await split(t);
    if (loserFirst) await f.finalize(11, RED, left);
    else await f.finalize(12, undefined, right);
    f.edit(1, { labels: [] });
    if (loserFirst) await f.finalize(12, undefined, right);
    else await f.finalize(11, RED, left);
    assertIdle(f);
    assertBlameless(f);
    assert.deepEqual(f.labelled(), [2]);
    const batch_id = loserFirst ? "n12-1" : "n11-1";
    const probe_tree = f.git("merge-tree", "--write-tree", f.tip(), "b2");
    const pins = { bisect_depth: "2", base_sha: f.tip(), probe_tree };
    const inputs = { batch_id, lane: "0", pr_numbers: "2", ...pins };
    assert.deepEqual(f.dispatches.slice(2), [{ batchId: batch_id, inputs }]);
  }
});

void test("a stacked half is split serially on the new main", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2, { baseRef: "b1" });
  f.open(3);
  f.open(4);
  await f.plan(10);
  f.fail(job());
  await f.finalize(10, RED);
  f.runs.set(11, RUNNING);
  const left = await attach(f, 11, 0);
  const right = await attach(f, 12, 1);
  await f.finalize(11, RED, left);
  await f.finalize(12, undefined, right);
  assert.deepEqual(probesOf(f).slice(2), [["n12-1", "0", "1"]]);
  assert.equal(f.dispatches.at(-1)?.inputs["base_sha"], f.tip());
});

void test("recovering the last probe drops the deferred half from the state", async (t) => {
  const { f, left } = await split(t);
  await f.finalize(11, RED, left);
  f.moveMain();
  f.runs.set(12, DONE);
  await f.plan(13);
  assert.equal(f.wal()?.version, 1);
  assert.ok(!("pendingBisect" in (f.wal() ?? {})));
});

void test("the last of two failed halves bisects again on the unmoved base", async (t) => {
  const { f, base, left, right } = await split(t);
  await f.finalize(12, RED, right);
  assert.deepEqual([f.lanes(), f.labelled()], [[0], [1, 2, 3, 4]]);
  await f.finalize(11, RED, left);
  assertSplitOnMain(f, 11, base);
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
  // Two reads come before the push; the crash comes after it.
  f.before.set("openPulls", () => {
    if (++reads > 2) throw new Error("crash");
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

void test("a green pair emits evidence once for the failed parent and shared base", async (t) => {
  const { f, base, left, right } = await split(t);
  const statuses: Record<string, unknown>[] = [];
  const evidence: unknown[] = [];
  f.deps.actionsStatus.postStatus = (sha, status) => {
    if (status.context.startsWith("ao-land-bisect-")) {
      assert.equal(sha, base);
      statuses.push({ ...status, creator: { login: "github-actions[bot]" } });
    }
    return Promise.resolve();
  };
  f.deps.github.statusesRest = () => Promise.resolve(statuses);
  Object.assign(f.deps, { reportGreenPair: (value: unknown) => evidence.push(value) });
  await f.finalize(11, undefined, left);
  assert.deepEqual(evidence, []);
  await f.finalize(12, undefined, right);
  assert.deepEqual(evidence, [{ run: "10", attempt: "1", base }]);
});

void test("bisects a mixed urgent stack prefix without invalidating the probe", async (t) => {
  const f = liveFixture(t);
  f.open(7, { labels: ["land-urgent"], queuedAt: 1 });
  f.open(1, { labels: ["land"], queuedAt: 2 });
  f.open(2, { labels: ["land-urgent"], baseRef: "b1", queuedAt: 3 });
  f.open(3, { labels: ["land-urgent"], queuedAt: 4 });
  await f.plan(10);
  assert.deepEqual(
    f.active().pulls.map(({ number }) => number),
    [7, 1, 2, 3],
  );
  f.fail(job());
  await f.finalize(10, RED);
  assert.deepEqual(probesOf(f), [["n10-1", "0", "7,1"]]);
  f.runs.set(11, RUNNING);
  const { outputs, lines } = await f.planProbe(11, 0);
  assert.equal(outputs["has_batch"], "true", lines.join("\n"));
  assert.deepEqual(numbers(f, 0), [7, 1]);
  assertBlameless(f);
});

void test("re-bisects an urgent stack on moved main without dropping the normal parent", async (t) => {
  const f = liveFixture(t);
  f.open(7, { labels: ["land-urgent"], queuedAt: 1 });
  f.open(1, { labels: ["land"], queuedAt: 2 });
  f.open(2, { labels: ["land-urgent"], baseRef: "b1", queuedAt: 3 });
  f.open(3, { labels: ["land-urgent"], queuedAt: 4 });
  f.open(4, { labels: ["land-urgent"], queuedAt: 5 });
  f.open(5, { labels: ["land-urgent"], queuedAt: 6 });
  await f.plan(10);
  f.fail(job());
  await f.finalize(10, RED);
  assert.deepEqual(probesOf(f), [
    ["n10-1-L", "0", "7,1,2"],
    ["n10-1-R", "1", "3,4,5"],
  ]);
  f.runs.set(11, RUNNING);
  const probe = await attach(f, 11, 0);
  assert.deepEqual(numbers(f, 0), [7, 1, 2]);
  f.dispatches.length = 0;
  f.moveMain("moved");
  f.fail(job());
  await f.finalize(11, RED, probe);
  assert.deepEqual(probesOf(f), [
    ["n11-1-L", "0", "7"],
    ["n11-1-R", "1", "1,2"],
  ]);
  f.runs.set(12, RUNNING);
  f.runs.set(13, RUNNING);
  const left = await f.planProbe(12, 0);
  const right = await f.planProbe(13, 1);
  assert.equal(left.outputs["has_batch"], "true", left.lines.join("\n"));
  assert.equal(right.outputs["has_batch"], "true", right.lines.join("\n"));
  assert.deepEqual(numbers(f, 0), [7]);
  assert.deepEqual(numbers(f, 1), [1, 2]);
  assertBlameless(f);
});
