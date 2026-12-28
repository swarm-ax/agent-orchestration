import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixture, GREEN, job, RED } from "./coordinator-harness.process.test.ts";

type Fixture = ReturnType<typeof fixture>;
const DONE = { status: "completed", run_attempt: 1 };
const hook = (f: Fixture, name: string, body: string) => {
  writeFileSync(join(f.bare, "hooks", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};
const tree = (f: Fixture, commit: string) => f.run(f.repo, "rev-parse", `${commit}^{tree}`);

void test("S1: the next turn removes a branch whose push succeeded without an answer", async (t) => {
  const f = fixture(t);
  f.open(1);
  hook(f, "post-update", 'case "$1" in refs/heads/land/*) kill -9 $PPID ;; esac');
  await assert.rejects(f.plan(10));
  assert.equal(f.branches(), "refs/heads/land/shadow-s10");
  assert.equal(f.active().candidateSha, f.tipOf("land/shadow-s10"));
  hook(f, "post-update", "exit 0");
  f.pulls.pop();
  f.runs.set(10, DONE);
  assert.equal((await f.plan(11)).outputs["has_batch"], "false");
  assert.equal(f.branches(), "");
  assert.equal(f.wal()?.batchId, null);
});

void test("S1: a refused WAL write creates no branch", async (t) => {
  const f = fixture(t);
  f.open(1);
  hook(f, "update", 'case "$1" in refs/ao-queue/*) exit 1 ;; esac');
  await assert.rejects(f.plan(10), /hook declined/u);
  assert.equal(f.branches(), "");
  assert.equal(f.wal(), null);
});

void test("S2: an existing branch is refused before the WAL changes", async (t) => {
  const f = fixture(t);
  f.open(1);
  f.setBranch("land/shadow-s10", f.tipOf("main"));
  await assert.rejects(f.plan(10), /already exists/u);
  assert.equal(f.wal(), null);
});

void test("S1: a lost answer keeps the WAL active whatever the batch is called", async (t) => {
  const f = fixture(t);
  f.open(1);
  hook(f, "post-update", 'case "$1" in refs/heads/land/*) kill -9 $PPID ;; esac');
  await assert.rejects(f.plan(10, [], 0, { batchId: "rejected" }));
  assert.equal(f.active().tempBranch, "land/shadow-rejected");
});

void test("S2: a branch created during the push race survives, even at the same commit", async (t) => {
  for (const same of [true, false]) {
    const f = fixture(t);
    f.open(1);
    const { candidate_sha: candidate = "" } = (await f.plan(9)).outputs;
    await f.finalize(9, GREEN);
    const { shadowJudged } = f.wal() as { shadowJudged?: string[] };
    const foreign = same ? candidate : f.tipOf("main");
    const bare = `git --git-dir='${f.bare}'`;
    const active = `${bare} cat-file blob refs/ao-queue/state:state.json | grep -q '"batchId":"s10"'`;
    const create = `${bare} update-ref refs/heads/land/shadow-s10 ${foreign}`;
    f.beforePush(`if ${active}; then ${create}; fi`);
    await assert.rejects(f.plan(10, [1]), /already exists/u);
    f.beforePush("");
    assert.equal(f.wal()?.batchId, null);
    assert.deepEqual((f.wal() as { shadowJudged?: string[] }).shadowJudged, shadowJudged);
    f.runs.set(10, DONE);
    assert.equal((await f.plan(11, [1])).outputs["batch_id"], "s11");
    assert.equal(f.tipOf("land/shadow-s10"), foreign);
  }
});

void test("S2: a branch created while the remote handles the push survives", async (t) => {
  const f = fixture(t);
  f.open(1);
  const { candidate_sha: candidate = "" } = (await f.plan(9)).outputs;
  await f.finalize(9, GREEN);
  const target = "refs/heads/land/shadow-s10";
  hook(f, "update", `[ "$1" != ${target} ] || git update-ref ${target} ${candidate}`);
  await assert.rejects(f.plan(10, [1]), /\[remote rejected\]/u);
  assert.equal(f.wal()?.batchId, null);
  assert.equal((await f.plan(11, [1])).outputs["batch_id"], "s11");
  assert.equal(f.tipOf("land/shadow-s10"), candidate);
});

void test("S2: a push that the remote declines returns the WAL to idle with its reason", async (t) => {
  const f = fixture(t);
  f.open(1);
  hook(f, "update", 'case "$1" in refs/heads/land/*) exit 1 ;; esac');
  await assert.rejects(f.plan(10), /hook declined/u);
  assert.equal(f.wal()?.batchId, null);
  assert.equal(f.branches(), "");
});

void test("S3: a pull request opened on the shadow branch keeps its branch", async (t) => {
  for (const over of [{ headRef: "land/shadow-s10" }, { baseRef: "land/shadow-s10" }]) {
    const f = fixture(t);
    const first = f.open(1);
    const { candidate_sha: candidate } = (await f.plan(10)).outputs;
    f.pulls.push({ ...first, number: 9, labels: [], ...over });
    assert.match((await f.finalize(10, GREEN)).join(), /^PASS/u);
    assert.equal(f.tipOf("land/shadow-s10"), candidate);
    assert.equal(f.wal()?.batchId, null);
  }
});

void test("S3: recovery keeps a pull request branch named by a tampered WAL", async (t) => {
  for (const asPull of [true, false]) {
    const f = fixture(t);
    const first = f.open(1);
    await f.plan(10);
    const { candidateSha } = f.active();
    f.setBranch("land/shadow-pr", candidateSha);
    if (asPull) f.pulls.push({ ...first, number: 9, headRef: "land/shadow-pr", labels: [] });
    f.store({ tempBranch: "land/shadow-pr" });
    f.runs.set(10, DONE);
    assert.equal((await f.plan(11)).outputs["batch_id"], "s11");
    assert.equal(f.tipOf("land/shadow-pr"), candidateSha);
    f.store({ tempBranch: "land/shadow-pr", candidateSha });
    await f.finalize(11, GREEN);
    assert.equal(f.tipOf("land/shadow-pr"), candidateSha);
    assert.equal(f.wal()?.batchId, null);
  }
});

async function bisected(f: Fixture) {
  for (const number of [1, 2, 3, 4]) f.open(number);
  await f.plan(10);
  const middle = `${f.active().candidateSha}~2`;
  const expectedProbeTree = tree(f, middle);
  f.fail(job());
  const report = (await f.finalize(10, RED)).join("\n");
  const pins = { expectedBaseSha: f.tipOf("main"), expectedProbeTree };
  return { report, pins };
}
const edit = (f: Fixture, index: number, change: Partial<Fixture["pulls"][number]>) => {
  const pull = f.pulls[index];
  assert.ok(pull);
  f.pulls[index] = { ...pull, ...change };
};

void test("S4: a probe is refused when a member is held", async (t) => {
  const f = fixture(t);
  const { pins } = await bisected(f);
  edit(f, 1, { labels: ["land", "hold"] });
  const held = await f.plan(11, [1, 2], 1, pins);
  assert.deepEqual(held.outputs, { has_batch: "false" });
  assert.match(
    held.lines.join("\n"),
    /probe invalidated: \[#1\] is not.*\n- #2 not admitted: hold/u,
  );
  assert.equal(f.branches(), "");
  assert.equal(f.wal()?.batchId, null);
});

void test("S4: a probe is refused when code, members or main change", async (t) => {
  const f = fixture(t);
  const { pins } = await bisected(f);
  const refused = async (numbers: number[], reason: RegExp) => {
    const { outputs, lines } = await f.plan(11, numbers, 1, pins);
    assert.deepEqual(outputs, { has_batch: "false" });
    assert.match(lines.join("\n"), reason);
    assert.equal(f.wal()?.batchId, null);
  };
  await refused([1, 3], /probe invalidated: \[#1, #3\]/u);
  await refused([1, 1], /probe invalidated: \[#1\]/u);
  await refused([], /probe invalidated: \[\]/u);
  const { headSha, headRef, body } = f.open(5);
  f.pulls.pop();
  edit(f, 0, { headSha, headRef, body });
  await refused([1, 2], /probe invalidated: \[#1, #2\]/u);
  f.moveMain();
  await refused([1, 2], /probe invalidated: main advanced from/u);
});

void test("S4: the printed command replays the probed tree after a title edit", async (t) => {
  const f = fixture(t);
  const { pins, report } = await bisected(f);
  const { expectedBaseSha: base, expectedProbeTree: probe } = pins;
  const batch = "-f pr_numbers=1,2 -f bisect_depth=1";
  const command = `gh workflow run land-queue.yml ${batch} -f base_sha=${base} -f probe_tree=${probe}`;
  assert.ok(report.includes(command), report);
  edit(f, 0, { title: "A better title" });
  assert.equal((await f.plan(11, [1, 2], 1, pins)).outputs["has_batch"], "true");
  assert.deepEqual(f.numbers(), [1, 2]);
  assert.equal(tree(f, f.active().candidateSha), probe);
  assert.match((await f.finalize(11, GREEN, { prNumbers: [1, 2] })).join(), /^PASS/u);
});

void test("S5: a WAL that names main or a pull request branch writes nothing there", async (t) => {
  const f = fixture(t);
  f.open(1);
  await f.plan(10);
  const before = f.wal();
  for (const tempBranch of ["main", "b1", "land/../main"])
    assert.throws(() => f.store({ tempBranch }), /invalid/u);
  assert.deepEqual(f.wal(), before);
  f.store({ tempBranch: "land/shadow-x.y", batchId: "x.y" });
  f.setBranch("land/shadow-xy", f.active().candidateSha);
  f.runs.set(10, DONE);
  assert.equal((await f.plan(11)).outputs["batch_id"], "s11");
  assert.match(f.branches(), /shadow-s10[^]*shadow-s11[^]*shadow-xy/u);
});
