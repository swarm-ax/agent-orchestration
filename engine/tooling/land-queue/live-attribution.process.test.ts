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

const cancelledShard = job({
  name: "typescript / ts-process-queue (3/12)",
  conclusion: "cancelled",
  steps: [],
  html_url: "https://github.test/job/699",
});
const failedShard = job({
  name: "typescript / ts-process-queue (1/12)",
  steps: [{ name: "Run process shard", conclusion: "failure" }],
  html_url: "https://github.test/job/704",
});
const aggregate = job({
  name: "typescript / typescript",
  html_url: "https://github.test/job/218",
});
const cancelledAfterTimeout = {
  ...failedShard,
  conclusion: "cancelled",
  notes: ["The job exceeded the maximum execution time."],
};
const otherShard = job({
  name: "typescript / ts-process-queue (2/12)",
  html_url: "https://github.test/job/782",
});

for (const [scenario, candidates, selected] of [
  ["failed shard with a failed aggregate", [failedShard, aggregate], [failedShard]],
  ["timeout after a failed step", [{ ...failedShard, conclusion: "timed_out" }], [failedShard]],
  ["cancellation after a timeout and a failed step", [cancelledAfterTimeout], [failedShard]],
  ["aggregate as the only failure", [aggregate], [aggregate]],
  ["several failed shards", [failedShard, otherShard], [failedShard, otherShard]],
] as const) {
  void test(`ejection links ${scenario}`, async (t) => {
    const f = liveFixture(t);
    f.open(1);
    await f.plan(10);
    const cancelled =
      selected[0] === aggregate
        ? { ...cancelledShard, name: "native-engine / cancelled job" }
        : cancelledShard;
    f.fail(cancelled, ...candidates);
    f.deps.actions.jobLogTail = () => assert.fail("ejection should not read logs");
    await f.finalize(10, RED);
    const body = f.comments[0]?.body ?? "";
    assert.ok(body.endsWith(`Job: ${selected[0].html_url}`), body);
    assert.deepEqual(
      body.match(/https:\/\/github\.test\/job\/\d+/gu)?.sort(),
      selected.map(({ html_url }) => html_url).sort(),
    );
    assert.deepEqual(
      body
        .split("\n")
        .filter((line) => line.startsWith("- "))
        .map((line) => line.split(": ")[0]),
      selected.map(({ name }) => `- ${name}`),
    );
  });
}

void test("bisection uses the timed-out shard's failure rather than aggregate annotations", async (t) => {
  const f = liveFixture(t);
  for (let n = 1; n <= 4; n++) f.open(n, { file: `src/file${n}.ts` });
  await f.plan(10);
  const requests: number[] = [];
  f.deps.actions.jobLogTail = (id) => {
    requests.push(id);
    return Promise.resolve("src/file3.ts:5:1 error");
  };
  f.fail(
    cancelledShard,
    { ...aggregate, annotations: [{ path: "src/file2.ts", annotation_level: "failure" }] },
    { ...failedShard, id: 704, conclusion: "timed_out" },
  );
  assert.match(await f.finalize(10, RED), /bisect attribution: suspect #3/u);
  assert.deepEqual(requests, [704]);
  assertBlameless(f);
});

void test("judge keeps a step-less timed-out shard ahead of a failed aggregate and drops cancelled siblings", async () => {
  const { judge } = await import("./judge.ts");
  const timedOut = job({
    name: "typescript / ts-process (2/8)",
    conclusion: "timed_out",
    steps: [],
    notes: [],
    html_url: "https://github.test/job/902",
  });
  const verdict = await judge(
    {
      actions: {
        run: () => Promise.resolve(undefined),
        badJobs: () => Promise.resolve([cancelledShard, aggregate, timedOut]),
      },
      now: () => 0,
    },
    {
      infraRetries: 0,
      pulls: [{ number: 1, headSha: "b".repeat(40), originalBase: "main", retargeted: false }],
    },
    {
      command: "finalize",
      runId: 10,
      runAttempt: 1,
      batchId: "b10",
      candidateSha: "a".repeat(40),
      expectedBaseSha: "",
      expectedProbeTree: "",
      prNumbers: [],
      lane: 0,
      bisectDepth: 0,
      results: RED,
    },
  );
  assert.equal(verdict.jobUrl, timedOut.html_url);
  assert.deepEqual(verdict.jobs, [timedOut]);
  assert.deepEqual(verdict.failed, ["- typescript / ts-process (2/8): timed out"]);
});

void test("bisection ignores a timed-out on-fail-typescript hook ahead of a failed shard", async (t) => {
  const f = liveFixture(t);
  for (let n = 1; n <= 4; n++) f.open(n, { file: `src/file${n}.ts` });
  await f.plan(10);
  const requests: number[] = [];
  f.deps.actions.jobLogTail = (id) => {
    requests.push(id);
    return Promise.resolve("src/file3.ts:5:1 error");
  };
  f.fail(
    job({
      name: "on-fail-typescript",
      id: 905,
      conclusion: "cancelled",
      steps: [],
      notes: ["The job has exceeded the maximum execution time of 5m0s"],
      html_url: "https://github.test/job/905",
    }),
    { ...failedShard, id: 704 },
  );
  assert.match(await f.finalize(10, RED), /bisect attribution: suspect #3/u);
  assert.deepEqual(requests, [704]);
  assertBlameless(f);
});
