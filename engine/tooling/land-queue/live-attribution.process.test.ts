import assert from "node:assert/strict";
import { test } from "node:test";

import { job, RED } from "./coordinator-harness.process.test.ts";
import { liveFixture } from "./live-harness.process.test.ts";

type Fixture = ReturnType<typeof liveFixture>;
const RUNNING = { status: "in_progress", run_attempt: 1 };
const probesOf = (f: Fixture) =>
  f.dispatches.map(({ batchId, inputs }) => [batchId, inputs["lane"], inputs["pr_numbers"]]);
const assertBlameless = (f: Fixture) => {
  assert.deepEqual(f.comments, []);
  assert.deepEqual(f.wal()?.requeueCounts, {});
};
const attach = async (f: Fixture, runId: number, lane: 0 | 1) => {
  const { batchId, prNumbers, bisectDepth } = await f.probe(runId, lane);
  return { lane, batchId, prNumbers, bisectDepth };
};

void test("annotation isolates a middle pull without ejecting it before its solo run", async (t) => {
  const f = liveFixture(t);
  for (let n = 1; n <= 4; n++)
    f.open(n, n === 3 ? { file: "engine/src/commands-routing/defer-write-checks.ts" } : {});
  await f.plan(10);
  f.fail(
    job({
      annotations: [
        { path: "src/commands-routing/defer-write-checks.ts", annotation_level: "failure" },
      ],
    }),
  );
  const log = await f.finalize(10, RED);
  assert.match(log, /bisect attribution: suspect #3/u);
  assert.deepEqual(probesOf(f), [
    ["n10-1-L", "0", "1,2,4"],
    ["n10-1-R", "1", "3"],
  ]);
  assertBlameless(f);
  f.runs.set(11, RUNNING);
  f.runs.set(12, RUNNING);
  await attach(f, 11, 0);
  const right = await attach(f, 12, 1);
  await f.finalize(12, RED, right);
  assert.deepEqual(
    f.comments.map(({ pr }) => pr),
    [3],
  );
});

void test("ambiguous and missing annotations retain balanced splitting", async (t) => {
  for (const missing of [false, true]) {
    const f = liveFixture(t);
    for (let n = 1; n <= 4; n++)
      f.open(n, { file: n === 1 ? "one/shared.ts" : n === 3 ? "two/shared.ts" : `file${n}` });
    await f.plan(10);
    f.fail(
      job({ annotations: missing ? [] : [{ path: "shared.ts", annotation_level: "failure" }] }),
    );
    const log = await f.finalize(10, RED);
    assert.match(log, /bisect attribution fallback/u);
    assert.deepEqual(
      probesOf(f).map(([, lane, prs]) => [lane, prs]),
      [
        ["0", "1,2"],
        ["1", "3,4"],
      ],
    );
    assertBlameless(f);
  }
});

void test("a failed git evidence read cannot produce an attribution", async (t) => {
  const f = liveFixture(t);
  const { attributionFiles } = await import("./probes.ts");
  assert.equal(attributionFiles(f.repo, "missing", "missing", [], []), undefined);
});

void test("log fallback skips aggregate jobs and isolates the matching pull", async (t) => {
  const f = liveFixture(t);
  for (let n = 1; n <= 4; n++) f.open(n, { file: `src/file${n}.ts` });
  await f.plan(10);
  const requested: number[] = [];
  f.deps.actions.jobLogTail = (id) => {
    requested.push(id);
    return Promise.resolve("src/file3.ts:5:1 error");
  };
  f.fail(job({ name: "typescript / typescript", id: 11 }), job({ id: 12 }));
  const result = await f.finalize(10, RED);
  assert.deepEqual(requested, [12]);
  assert.match(result, /bisect attribution: suspect #3/u);
  assert.deepEqual(
    probesOf(f).map(([, lane, prs]) => [lane, prs]),
    [
      ["0", "1,2,4"],
      ["1", "3"],
    ],
  );
  assertBlameless(f);
});

void test("subset uses the merge tip when the planned candidate is sealed", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  const { planBatch } = await import("./planner.ts");
  const { subsetTip } = await import("./probes.ts");
  const base = f.active().baseSha;
  const planned = planBatch({ repo: f.repo, baseSha: base, pulls: f.pulls });
  const seal = "e".repeat(40);
  assert.equal(
    subsetTip(f.repo, base, planned.entries, f.pulls, () => ({ ...planned, tipSha: seal })),
    planned.mergeTipSha,
  );
});

void test("annotations without a match read the log and isolate the failing command", async (t) => {
  const f = liveFixture(t);
  const handler = "engine/src/commands/escalate/handler.ts";
  for (let n = 1; n <= 4; n++) f.open(n, { file: n === 3 ? handler : `file${n}` });
  await f.plan(10);
  const requested: number[] = [];
  f.deps.actions.jobLogTail = (id) => {
    requested.push(id);
    return Promise.resolve("✖ deferred: escalate: --assets stays deferred\n");
  };
  f.fail(job({ id: 12, annotations: [{ path: "file9", annotation_level: "failure" }] }));
  const log = await f.finalize(10, RED);
  assert.deepEqual(requested, [12]);
  assert.match(log, /bisect attribution: suspect #3/u);
});
