import assert from "node:assert/strict";
import { test } from "node:test";

import { fixture, job, OOM, RED } from "./coordinator-harness.process.test.ts";
import { GitHubError } from "./github.ts";
import { DONE, liveFixture } from "./live-harness.process.test.ts";

type Fixture = ReturnType<typeof liveFixture>;
const refused = (status: number) => new GitHubError(status, `refused (${status})`);
const STATE = "git push refs/ao-queue/state";
const assertIdle = (f: Fixture) => {
  assert.equal(f.wal()?.batchId, null);
  assert.deepEqual(
    f.refs().filter((ref) => ref.startsWith("land/")),
    [],
  );
};
const count = (f: Fixture, pattern: RegExp) => f.events().filter((e) => pattern.test(e)).length;
const assertNothingLanded = (f: Fixture, main: string) => {
  assert.equal(count(f, /^status|^retarget|git push refs\/heads\/main/u), 0);
  assert.equal(f.tip(), main);
};

void test("lands one pull request in the certified order", async (t) => {
  const f = liveFixture(t);
  const { headSha } = f.open(1, { labels: ["Land"] });
  const { outputs } = await f.plan(10);
  const { candidateSha, tempBranch } = f.active();
  assert.equal(tempBranch, "land/batch-b10");
  assert.equal(outputs["candidate_sha"], candidateSha);
  f.forget();
  assert.match(await f.finalize(10), /^LANDED [0-9a-f]{40}: #1$/mu);
  assert.deepEqual(f.events(), [
    "status ao-land-verified=success by actions",
    "status ao-land-certified=success by app",
    STATE,
    "git push refs/heads/main",
    "git delete refs/heads/land/batch-b10",
    "unlabel #1 Land",
    "git delete refs/heads/b1",
    STATE,
  ]);
  assert.equal(f.tip(), candidateSha);
  assert.equal(f.tip("main^2"), headSha);
  assertIdle(f);
  assert.deepEqual(f.comments, []);
});

void test("lands a stack, retargets it first and starts the next turn", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2, { baseRef: "b1" });
  await f.plan(10);
  f.open(3);
  f.open(4, { baseRef: "b2", labels: [] });
  f.forget();
  await f.finalize(10);
  assert.deepEqual(f.events(), [
    "status ao-land-verified=success by actions",
    "status ao-land-certified=success by app",
    STATE,
    "retarget #2 main",
    "retarget #4 main",
    "git push refs/heads/main",
    "git delete refs/heads/land/batch-b10",
    "unlabel #1 land",
    "unlabel #2 land",
    "git delete refs/heads/b1",
    "git delete refs/heads/b2",
    STATE,
    "dispatch land-queue.yml main",
  ]);
  assert.deepEqual(f.dispatches, [{ batchId: "n10-1", inputs: { batch_id: "n10-1" } }]);
  assert.deepEqual(f.refs(), ["b3", "b4", "main"]);
  assertIdle(f);
});

void test("keeps a landed branch that is used, moved or not merged yet", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  f.open(3);
  await f.plan(10);
  f.before.set("removeLabel", () => {
    f.before.clear();
    f.git("update-ref", "refs/heads/b2", f.tip("b3"));
    f.pulls.push({ ...f.open(9, { labels: [] }), number: 8, headRef: "b1" });
  });
  await f.finalize(10);
  assert.deepEqual(f.refs(), ["b1", "b2", "b9", "main"]);
  const slow = liveFixture(t);
  slow.open(1);
  await slow.plan(10);
  let polls = 0;
  slow.before.set("sleep", () => polls++);
  const read = slow.deps.github.pull;
  slow.deps.github.pull = async (number) => ({ ...(await read(number)), state: "OPEN" });
  await slow.finalize(10);
  assert.equal(polls, 4);
  assert.deepEqual(slow.refs(), ["b1", "main"]);
  assertIdle(slow);
});

void test("a blocker found at certification posts no status and ejects only its pull", async (t) => {
  const cases = [
    [{ labels: ["land", "hold"] }, "hold-label"],
    [{ unresolvedThreadCount: 1 }, "unresolved-threads"],
    [{ headSha: "e".repeat(40) }, "land-head-mismatch"],
    [{ isDraft: true }, "draft"],
  ] as const;
  for (const [change, reason] of cases) {
    const f = liveFixture(t);
    f.open(1);
    f.open(2);
    f.open(3, { baseRef: "b2" });
    await f.plan(10);
    const main = f.tip();
    f.edit(2, change);
    f.forget();
    assert.match(await f.finalize(10), new RegExp(`NOT certifiable[^]*#2: ${reason}`, "u"));
    assertNothingLanded(f, main);
    assertIdle(f);
    assert.deepEqual(
      f.comments.map(({ pr }) => pr),
      [2, 3],
    );
    assert.match(f.comments[0]?.body ?? "", new RegExp(`land queue: ${reason}`, "u"));
    assert.match(f.comments[1]?.body ?? "", /ancestor-ejected:#2/u);
    assert.deepEqual(f.pulls[0]?.labels, ["land"]);
    assert.equal(f.dispatches.length, 1);
  }
});

void test("a moved main, a withdrawal and a closed pull blame nobody", async (t) => {
  for (const change of [
    (f: Fixture) => f.moveMain(),
    (f: Fixture) => f.edit(2, { labels: [] }),
    (f: Fixture) => f.edit(2, { state: "CLOSED" }),
    (f: Fixture) => f.edit(2, { baseRef: "b1" }),
  ]) {
    const f = liveFixture(t);
    f.open(1);
    f.open(2);
    await f.plan(10);
    change(f);
    const main = f.tip();
    f.forget();
    await f.finalize(10);
    if (f.pulls[1]?.baseRef === "main") {
      assertNothingLanded(f, main);
      assert.equal(count(f, /^unlabel|^comment/u), 0);
    }
    assert.deepEqual(f.comments, []);
    assertIdle(f);
    assert.equal(f.dispatches.length, 1);
  }
});

void test("a main that moves just before the push restores the stack and blames nobody", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2, { baseRef: "b1" });
  await f.plan(10);
  let main = "";
  f.before.set("retarget 2", () => {
    f.before.clear();
    main = f.moveMain();
  });
  f.forget();
  assert.match(await f.finalize(10), /NOT landed: main moved/u);
  assert.equal(f.tip(), main);
  assert.deepEqual(
    f.pulls.map((pull) => pull.baseRef),
    ["main", "b1"],
  );
  assertIdle(f);
  assert.deepEqual(f.labelled(), [1, 2]);
  assert.deepEqual(f.comments, []);
  assert.deepEqual(f.wal()?.requeueCounts, {});
  assert.equal(f.dispatches.length, 1);
});

void test("a push that GitHub refuses fails the job without a hot loop", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.hook("update", '[ "$1" != refs/heads/main ]');
  await assert.rejects(f.finalize(10), /hook declined/u);
  assertIdle(f);
  assert.deepEqual(f.dispatches, []);
  assert.deepEqual(f.labelled(), [1]);
});

void test("a push that lands without an answer completes its cleanup at once", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  const { candidateSha } = f.active();
  f.hook("post-update", 'case "$1" in refs/heads/main) kill -9 $PPID ;; esac');
  assert.match(await f.finalize(10), /LANDED/u);
  assert.equal(f.tip(), candidateSha);
  assertIdle(f);
  assert.deepEqual(f.refs(), ["main"]);
  assert.deepEqual(f.labelled(), []);
});

void test("the next turn completes a batch that landed before a crash", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2, { baseRef: "b1" });
  await f.plan(10);
  f.open(3);
  const requeueCounts = { [`9:${"a".repeat(40)}`]: 2 };
  f.store({ requeueCounts });
  f.before.set("retarget 2", () => {
    f.before.clear();
    let reads = 0;
    // The first read is the check before the push; the crash comes after the push.
    f.before.set("openPulls", () => {
      if (++reads > 1) throw new Error("crash");
    });
  });
  await assert.rejects(f.finalize(10), /crash/u);
  assert.equal(f.active().batchId, "b10");
  f.before.clear();
  f.moveMain();
  f.runs.set(10, DONE);
  const { outputs, lines } = await f.plan(11);
  assert.match(lines.join("\n"), /LANDED [0-9a-f]{40}: #1, #2/u);
  assert.equal(outputs["batch_id"], "b11");
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [3],
  );
  assert.deepEqual(f.active().requeueCounts, requeueCounts);
  assert.deepEqual(f.labelled(), [3]);
  assert.deepEqual(f.refs(), ["b3", "land/batch-b11", "main"]);
});

void test("the next turn restores retargets when a batch crashed before its push", async (t) => {
  for (const moved of [false, true]) {
    const f = liveFixture(t);
    f.open(1);
    f.open(2, { baseRef: "b1" });
    f.open(3, { baseRef: "b2" });
    await f.plan(10);
    f.failures.set("retarget 3", refused(500));
    await assert.rejects(f.finalize(10));
    f.failures.clear();
    f.edit(2, { baseRef: "main" });
    if (moved) f.moveMain();
    f.runs.set(10, DONE);
    assert.equal((await f.plan(11)).outputs["batch_id"], "b11");
    assert.equal(f.pulls[1]?.baseRef, "b1");
    assert.deepEqual(f.refs().at(-2), "land/batch-b11");
  }
});

void test("a base that GitHub refuses to restore does not stall the queue", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2, { baseRef: "b1" });
  await f.plan(10);
  const pulls = f.active().pulls.map((pull) => ({ ...pull, retargeted: pull.number === 2 }));
  f.store({ pulls });
  f.edit(2, { baseRef: "main" });
  f.runs.set(10, DONE);
  f.failures.set("retarget 2", refused(500));
  await assert.rejects(f.plan(11), /failed to restore/u);
  assert.equal(f.active().batchId, "b10");
  f.failures.set("retarget 2", refused(422));
  const { outputs, lines } = await f.plan(12);
  assert.equal(outputs["batch_id"], "b12");
  assert.match(lines.join("\n"), /refused to restore a base/u);
});

void test("a refused retarget ejects its pull and descendants, not the healthy ones", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2, { baseRef: "b1" });
  f.open(3, { baseRef: "b2" });
  await f.plan(10);
  const main = f.tip();
  f.failures.set("retarget 2", refused(422));
  await f.finalize(10);
  assert.equal(f.tip(), main);
  assertIdle(f);
  assert.deepEqual(f.labelled(), [1]);
  assert.deepEqual(
    f.comments.map(({ pr }) => pr),
    [2, 3],
  );
  assert.equal(f.dispatches.length, 1);
});

void test("exit 137 reruns the failed jobs once and then backs off", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.fail(OOM);
  assert.match(await f.finalize(10, RED), /^RETRY.*no pull is blamed/u);
  assert.equal(f.active().infraRetries, 1);
  assert.equal(f.dispatches.length, 1);
  f.runs.set(10, { status: "in_progress", run_attempt: 1 });
  assert.match((await f.plan(11)).lines.join(), /still runs in 10/u);
  f.runs.set(10, DONE);
  assert.deepEqual((await f.plan(12)).outputs, { has_batch: "false" });
  assert.equal(count(f, /^rerun 10$/u), 1);
  assert.match(await f.finalize(10, RED, { runAttempt: 2 }), /^BACKOFF/u);
  assert.equal(f.dispatches.length, 1);
  f.runs.set(10, { status: "completed", run_attempt: 2 });
  assert.match((await f.plan(13)).lines.join(), /backing off/u);
  f.advance(300_000);
  assert.equal((await f.plan(14)).outputs["batch_id"], "b14");
  assert.equal(count(f, /^rerun/u), 1);
  assert.equal(count(f, /^unlabel|^comment/u), 0);
  assert.deepEqual(f.active().requeueCounts, {});
});

void test("a step-less timeout retries and backs off while a failed step bisects", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  const notes = [
    "The job has exceeded the maximum execution time of 15m0s",
    "The operation was canceled.",
  ];
  const hung = { name: "typescript / ts-bridge", conclusion: "cancelled", notes };
  f.fail(job({ ...hung, steps: [] }));
  assert.match(await f.finalize(10, RED), /^RETRY.*no pull is blamed/u);
  f.runs.set(10, DONE);
  await f.plan(11);
  assert.match(await f.finalize(10, RED, { runAttempt: 2 }), /^BACKOFF/u);
  assert.equal(count(f, /^unlabel|^comment/u), 0);
  assert.deepEqual(f.active().requeueCounts, {});
  f.runs.set(10, { status: "completed", run_attempt: 2 });
  f.advance(300_000);
  assert.equal((await f.plan(12)).outputs["batch_id"], "b12");
  assert.equal(count(f, /^rerun/u), 1);
  f.fail(job({ ...hung, steps: [{ name: "Tests", conclusion: "failure" }] }));
  assert.match(await f.finalize(12, RED), /bisect: probe/u);
});

void test("a refused rerun is replanned", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.fail(OOM);
  f.failures.set("dispatch", refused(500));
  assert.match(await f.finalize(10, RED), /could not dispatch the next turn/u);
  f.runs.set(10, DONE);
  f.failures.set("rerun", refused(403));
  assert.equal((await f.plan(11)).outputs["batch_id"], "b11");
});

void test("a failed batch of two probes both halves, ejects the culprit and its children", async (t) => {
  const f = liveFixture(t);
  const { headSha } = f.open(1);
  f.open(2);
  await f.plan(10);
  f.open(3, { baseRef: "b1" });
  f.open(4, { baseRef: "b1", labels: [] });
  const { baseSha, candidateSha } = f.active();
  f.fail(job({ name: "typescript / ts-bridge app-secret" }));
  assert.match(
    await f.finalize(10, RED),
    /bisect: probe [0-9a-f]{40} with prefix #1\nbisect: probe [0-9a-f]{40} with suffix #2 in parallel$/u,
  );
  assertIdle(f);
  assert.deepEqual(f.labelled(), [1, 2, 3]);
  const probe_tree = f.git("rev-parse", `${candidateSha}~1^{tree}`);
  const pins = { bisect_depth: "1", base_sha: baseSha };
  const left = { batch_id: "n10-1-L", lane: "0", pr_numbers: "1", ...pins, probe_tree };
  const alone = f.git("merge-tree", "--write-tree", baseSha, "b2");
  const right = { batch_id: "n10-1-R", lane: "1", pr_numbers: "2", ...pins, probe_tree: alone };
  assert.deepEqual(f.dispatches, [
    { batchId: "n10-1-L", inputs: left },
    { batchId: "n10-1-R", inputs: right },
  ]);

  const { batchId, prNumbers, bisectDepth } = await f.probe(11);
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [1],
  );
  await f.finalize(11, RED, { batchId, prNumbers, bisectDepth });
  assertIdle(f);
  assert.deepEqual(f.labelled(), [2]);
  assert.deepEqual(f.wal()?.requeueCounts, { [`1:${headSha}`]: 1 });
  assert.deepEqual(
    f.comments.map(({ pr }) => pr),
    [1, 3],
  );
  const [first] = f.comments;
  assert.equal(first?.key, `1:${headSha}:n10-1-L`);
  assert.match(first.body, /functional-defect[^]*ts-bridge \*\*\*: Tests[^]*Job: https:.*job\/1$/u);
  assert.equal(f.dispatches.length, 3);
});

void test("a green probe lands its prefix and keeps the suffix queued", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  f.fail(job());
  await f.finalize(10, RED);
  const { batchId, prNumbers, bisectDepth } = await f.probe(11);
  assert.match(
    await f.finalize(11, undefined, { batchId, prNumbers, bisectDepth }),
    /LANDED [0-9a-f]{40}: #1$/mu,
  );
  assert.deepEqual(f.labelled(), [2]);
  assert.deepEqual(f.dispatches.at(-1), { batchId: "n11-1", inputs: { batch_id: "n11-1" } });
});

void test("a defect counts every requeue and spares a head that moved", async (t) => {
  const f = liveFixture(t);
  const { headSha, number } = f.open(1);
  const key = `${number}:${headSha}`;
  f.fail(job());
  for (const runId of [10, 11, 12]) {
    f.edit(1, { labels: ["land"] });
    await f.plan(runId);
    await f.finalize(runId, RED);
  }
  assert.deepEqual(f.wal()?.requeueCounts, { [key]: 3 });
  f.edit(1, { labels: ["land"] });
  assert.match((await f.plan(13)).lines.join("\n"), /#1 ejected: max-requeues/u);
  assert.deepEqual(f.labelled(), []);
  const { headSha: next, body } = f.open(2);
  await f.plan(14);
  const moved = { headSha: "e".repeat(40), body: body.replace(next, "e".repeat(40)) };
  f.edit(2, moved);
  await f.finalize(14, RED);
  assert.deepEqual(f.labelled(), [2]);
});

void test("the deepest bisection ejects the whole probe", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  f.fail(job());
  await f.finalize(10, RED, { bisectDepth: 4 });
  assert.deepEqual(f.labelled(), []);
  assert.equal(f.comments.length, 2);
  assert.deepEqual(f.dispatches, []);
});

void test("planning ejects what cannot land and leaves what must wait", async (t) => {
  const f = liveFixture(t);
  f.open(1, { file: "same" });
  f.open(2, { file: "same" });
  f.open(3, { file: "late", labels: ["land-urgent", "LAND", "docs"] });
  f.open(4, { baseRef: "b3" });
  f.open(5, { labels: ["docs"], isDraft: true });
  f.open(6, { baseRef: "b5" });
  f.open(7, { labels: ["land", "hold"] });
  f.moveMain("late");
  f.edit(1, { labels: ["land-urgent"] });
  await f.plan(10);
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [1],
  );
  assert.deepEqual(
    f.pulls.map((pull) => pull.labels),
    [["land-urgent"], ["land"], ["docs"], [], ["docs"], ["land"], ["hold"]],
  );
  const bodies = new Map(f.comments.map(({ pr, body }) => [pr, body]));
  assert.deepEqual([...bodies.keys()], [3, 4, 7]);
  assert.match(
    bodies.get(3) ?? "",
    /conflicts-with-base\n- late\nJob: https:\/\/github\.test\/run/u,
  );
  assert.match(bodies.get(4) ?? "", /ancestor-eject:#3/u);
});

void test("a comment that fails does not hold the queue", async (t) => {
  const f = liveFixture(t);
  f.open(1, { labels: ["land", "hold"] });
  f.open(2);
  f.failures.set("comment", refused(403));
  const { outputs, lines } = await f.plan(10);
  assert.equal(outputs["has_batch"], "true");
  assert.match(lines.join("\n"), /could not comment on #1/u);
});

void test("an unpinned pr_numbers input fails closed before anything changes", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.runs.set(10, DONE);
  const [before, events] = [f.wal(), f.events()];
  const pins = { expectedBaseSha: f.tip(), expectedProbeTree: f.tip("main^{tree}") };
  const prNumbers = [1];
  for (const over of [
    { prNumbers },
    { prNumbers, bisectDepth: 1 },
    { prNumbers, ...pins },
    { prNumbers, ...pins, bisectDepth: 1, expectedBaseSha: "" },
    { prNumbers, ...pins, bisectDepth: 1, expectedProbeTree: "" },
  ])
    await assert.rejects(f.plan(11, over), /live pr_numbers need/u);
  assert.deepEqual([f.wal(), f.events()], [before, events]);
});

void test("a probe never labels, ejects or batches an unlabelled pull", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  f.open(3, { labels: ["land", "hold"] });
  f.edit(3, { labels: [] });
  await f.plan(10);
  f.fail(job());
  await f.finalize(10, RED);
  f.edit(1, { labels: [] });
  f.edit(3, { labels: ["land", "hold"] });
  await assert.rejects(f.probe(11), /no queued pull requests/u);
  assert.deepEqual(f.labelled(), [2, 3]);
  assert.deepEqual(f.comments, []);
  assertIdle(f);
});

void test("never takes over or deletes a branch that the batch did not create", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  const foreign = f.tip();
  const target = "refs/heads/land/batch-b10";
  f.git("update-ref", target, foreign);
  await assert.rejects(f.plan(10), /already exists/u);
  assert.equal(f.wal(), null);
  f.git("update-ref", "-d", target);
  f.hook("update", `[ "$1" != ${target} ] || git update-ref ${target} ${foreign}`);
  await assert.rejects(f.plan(10), /\[remote rejected\]/u);
  assert.equal(f.wal()?.batchId, null);
  assert.equal(f.tip(target), foreign);
  f.hook("update", "exit 0");
  await f.plan(11);
  f.edit(1, { labels: ["land", "hold"] });
  const open = { ...f.open(5, { labels: [] }), number: 6, headRef: "land/batch-b11" };
  f.pulls.push(open);
  await f.finalize(11);
  assert.equal(f.wal()?.batchId, null);
  assert.ok(f.refs().includes("land/batch-b11"));
});

void test("a lost push answer keeps the WAL for the next turn", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.hook("post-update", 'case "$1" in refs/heads/land/*) kill -9 $PPID ;; esac');
  await assert.rejects(f.plan(10));
  assert.equal(f.active().tempBranch, "land/batch-b10");
  f.hook("post-update", "exit 0");
  f.runs.set(10, DONE);
  assert.equal((await f.plan(11)).outputs["batch_id"], "b11");
  assert.deepEqual(f.refs(), ["b1", "land/batch-b11", "main"]);
});

void test("waits for a running shadow batch and then replaces it without a rerun", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  const { candidateSha } = f.active();
  f.git("update-ref", "refs/heads/land/shadow-b10", candidateSha);
  f.git("update-ref", "-d", "refs/heads/land/batch-b10");
  f.store({ tempBranch: "land/shadow-b10", infraRetries: 1, notBeforeMs: Number.MAX_SAFE_INTEGER });
  f.runs.set(10, { status: "in_progress", run_attempt: 1 });
  assert.match((await f.plan(11)).lines.join(), /still runs in 10/u);
  assert.match(await f.finalize(10), /no longer active/u);
  f.runs.set(10, DONE);
  assert.equal((await f.plan(12)).outputs["batch_id"], "b12");
  assert.deepEqual(f.refs(), ["b1", "land/batch-b12", "main"]);
  assert.equal(count(f, /^rerun/u), 0);
  f.store({ tempBranch: "land/other" });
  assert.match((await f.plan(13)).lines.join(), /not a live batch/u);
});

void test("only the active live batch can be finalized and shadow mode leaves it alone", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  const [before, events] = [f.wal(), f.events()];
  for (const over of [{ batchId: "b9" }, { candidateSha: f.tip() }, { runId: 9 }])
    assert.match(await f.finalize(10, undefined, over), /no longer active/u);
  assert.deepEqual([f.wal(), f.events()], [before, events]);
  const shadow = fixture(t);
  shadow.open(1);
  await shadow.plan(10);
  shadow.store({ tempBranch: "land/batch-s10" });
  assert.match((await shadow.plan(11)).lines.join(), /not a shadow batch/u);
});
