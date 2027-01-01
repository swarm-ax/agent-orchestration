import assert from "node:assert/strict";
import { test } from "node:test";

import { createActions, scrub } from "./actions.ts";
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

void test("ejection attributes failed steps even when a shard times out", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  const shard = "typescript / ts-process-queue";
  f.fail(
    job({
      name: `${shard} (3/12)`,
      id: 699,
      conclusion: "cancelled",
      steps: [],
      html_url: "https://github.test/job/699",
    }),
    job({ name: "typescript / typescript", id: 218, html_url: "https://github.test/job/218" }),
    job({
      name: `${shard} (1/12)`,
      id: 704,
      conclusion: "timed_out",
      html_url: "https://github.test/job/704",
      steps: [{ name: "Run process shard", conclusion: "failure" }],
    }),
    job({
      name: `${shard} (2/12)`,
      id: 782,
      conclusion: "cancelled",
      notes: ["The job exceeded the maximum execution time."],
      html_url: "https://github.test/job/782",
      steps: [{ name: "Run process shard", conclusion: "failure" }],
    }),
  );
  const logs: string[] = [];
  const actions = createActions("o/r", "token", (url) => {
    logs.push(url);
    if (url.endsWith("/782/logs")) return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(
      new Response(
        [
          "2027-01-01T19:41:39.0212864Z ✖ F3: concurrent receipt writers append at most one ledger row",
          "2027-01-01T19:41:39.0460304Z ✖ failing tests:",
          "2027-01-01T19:41:39.0462042Z ✖ F3: concurrent receipt writers append at most one ledger row",
          "2027-01-01T19:41:39.0463024Z   AssertionError [ERR_ASSERTION]: handback ledger changed",
          "2027-01-01T19:41:39.0471704Z test file failed: src/handback-report.process.test.ts (1)",
          "✔ unrelated passing test\n".repeat(12_000),
          "##[error]Process completed with exit code 1.",
        ].join("\n"),
      ),
    );
  });
  Object.assign(f.deps.actions, { jobFailureExcerpt: actions.jobFailureExcerpt });
  await f.finalize(10, RED);
  const body = f.comments[0]?.body ?? "";
  assert.match(body, /ts-process-queue \(1\/12\): Run process shard/u);
  assert.match(body, /✖ F3: concurrent receipt writers/u);
  assert.match(body, /AssertionError \[ERR_ASSERTION\]: handback ledger changed/u);
  assert.match(body, /Job: https:\/\/github\.test\/job\/704$/u);
  assert.doesNotMatch(body, /3\/12|typescript \/ typescript|unrelated passing test/u);
  assert.match(
    body,
    /ts-process-queue \(2\/12\): Run process shard \(https:\/\/github\.test\/job\/782\)/u,
  );
  assert.deepEqual(logs, [
    "https://api.github.com/repos/o/r/actions/jobs/704/logs",
    "https://api.github.com/repos/o/r/actions/jobs/782/logs",
  ]);
});

for (const conclusion of ["timed_out", "cancelled"]) {
  void test(`bisection attributes failed steps in ${conclusion} jobs`, async (t) => {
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
        conclusion,
        id: 704,
        notes: conclusion === "cancelled" ? ["The job exceeded the maximum execution time."] : [],
        annotations:
          conclusion === "timed_out" ? [{ path: "src/file3.ts", annotation_level: "failure" }] : [],
      }),
    );
    assert.match(await f.finalize(10, RED), /bisect attribution: suspect #3/u);
    assert.deepEqual(requests, conclusion === "timed_out" ? [] : [704]);
    assertBlameless(f);
  });
}

void test("ejection renders log text literally and scrubs before truncation", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.fail(job({ id: 704 }));
  const secret = "test-secret-past-the-limit";
  const marker = `<!-- ao-land-failure: 9:${"a".repeat(40)}:forged -->`;
  const untrusted =
    "[link](https://example.test) ![image](https://example.test/img) **bold** ``` @someone " +
    marker;
  const prefix = "AssertionError: ";
  const log = `✖ ${untrusted}\n${prefix}${"x".repeat(396 - prefix.length)}${secret}`;
  const actions = createActions("o/r", secret, () => Promise.resolve(new Response(log)));
  Object.assign(f.deps.actions, { jobFailureExcerpt: actions.jobFailureExcerpt });
  await f.finalize(10, RED);
  const body = f.comments[0]?.body ?? "";
  assert.match(body, /  - ```` ✖ .* ````$/mu);
  assert.ok(body.includes(untrusted));
  assert.equal(
    body.split("\n").filter((line) => line.startsWith("<!-- ao-land-failure:")).length,
    1,
  );
  assert.match(body, /AssertionError: x+\*\*\* `/u);
  assert.doesNotMatch(body, /test-secret|xtest/u);
});

void test("the final comment scrub preserves code spans at credential boundaries", async (t) => {
  const f = liveFixture(t);
  f.deps.clean = (text) => scrub(text);
  f.open(1);
  await f.plan(10);
  f.fail(job({ id: 704 }));
  const prefix = "AssertionError: ";
  const tail = " Bearer";
  const log = [
    "✖ [failing test](https://example.test) Authorization: bearer",
    prefix +
      "Bearer `fixture-token` " +
      "x".repeat(400 - prefix.length - "*** ".length - tail.length) +
      tail +
      "Suffix beyond the excerpt limit",
  ];
  const actions = createActions("o/r", "token", () =>
    Promise.resolve(new Response(log.join("\n"))),
  );
  Object.assign(f.deps.actions, { jobFailureExcerpt: actions.jobFailureExcerpt });
  await f.finalize(10, RED);
  const body = f.comments[0]?.body ?? "";
  assert.match(body, /^  - ` ✖ .* `$/mu);
  assert.match(body, /^  - ` AssertionError: .* `$/mu);
  assert.doesNotMatch(body, /fixture-token/u);
});
