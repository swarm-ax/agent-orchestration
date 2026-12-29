import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixture, GREEN, job, OOM, RED, T0 } from "./coordinator-harness.process.test.ts";
import { GitHubError } from "./github.ts";
import { idleWal, readWal, writeWalCas } from "./state.ts";
import { DEFAULT_CONFIG } from "./types.ts";

void test("exits without touching any ref when nothing is queued", async (t) => {
  const f = fixture(t);
  f.open(1, { labels: [] });
  assert.deepEqual((await f.plan(10)).outputs, { has_batch: "false" });
  assert.equal(f.wal(), null);
  assert.equal(f.branches(), "");
});

void test("plans a stack, records the WAL and pushes only a shadow branch", async (t) => {
  const f = fixture(t);
  const first = f.open(1);
  f.open(2, { baseRef: "b1" });
  f.open(3, { labels: ["land", "hold"] });
  const { outputs, lines } = await f.plan(10);
  const wal = f.active();
  assert.deepEqual(outputs, {
    has_batch: "true",
    batch_id: "s10",
    base_sha: wal.baseSha,
    candidate_sha: wal.candidateSha,
  });
  assert.equal(f.branches(), "refs/heads/land/shadow-s10");
  assert.equal(f.run(f.bare, "rev-parse", "land/shadow-s10"), wal.candidateSha);
  assert.equal(wal.validationRunId, 10);
  assert.deepEqual(
    wal.pulls.map((pull) => [pull.number, pull.originalBase, pull.retargeted]),
    [
      [1, "main", false],
      [2, "b1", false],
    ],
  );
  assert.equal(wal.pulls[0]?.headSha, first.headSha);
  assert.match(lines.join("\n"), /#3 not admitted: hold-label/u);
});

void test("tries unlabelled pull requests without weakening admission", async (t) => {
  const f = fixture(t);
  f.open(1, { labels: [] });
  f.open(2, { labels: [], unresolvedThreadCount: 1 });
  f.open(3, { labels: [], body: "no pinned head" });
  f.open(4);
  f.open(5, { labels: [], isDraft: true });
  const { lines } = await f.plan(10, [1, 2, 3, 5, 99]);
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [1],
  );
  const text = lines.join("\n");
  assert.match(text, /#2 not admitted: unresolved-threads/u);
  assert.match(text, /#3 not admitted: invalid-land-head/u);
  assert.match(text, /#5 not admitted: draft/u);
  assert.match(text, /#99 ejected: not-open/u);
  assert.doesNotMatch(text, /#4/u);
  assert.match((await f.finalize(10, GREEN, { prNumbers: [1] }))[0] ?? "", /^PASS/u);
});

void test("defers a conflict inside the batch and ejects a conflict with main", async (t) => {
  const f = fixture(t);
  f.open(1, { file: "same" });
  f.open(2, { file: "same" });
  f.open(3, { file: "late" });
  f.moveMain("late");
  const { lines } = await f.plan(10);
  assert.match(lines.join("\n"), /#2 defer: conflicts-with-batch \["same"\]/u);
  assert.match(lines.join("\n"), /#3 eject: conflicts-with-base \["late"\]/u);
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [1],
  );
});

void test("a green batch reports PASS, then cleans the branch and the WAL", async (t) => {
  const f = fixture(t);
  f.open(1);
  await f.plan(10);
  const lines = await f.finalize(10, GREEN);
  assert.match(lines.join(), /^PASS \(would certify & push\) [0-9a-f]{40}: #1$/u);
  assert.equal(f.wal()?.batchId, null);
  assert.equal(f.branches(), "");
  assert.deepEqual(f.effects, []);
});

void test("a judged batch does not run again until a head or main changes or it is asked for", async (t) => {
  const f = fixture(t);
  f.open(1);
  await f.plan(10);
  await f.finalize(10, GREEN);
  const again = await f.plan(11);
  assert.equal(again.outputs["has_batch"], "false");
  assert.match(again.lines.join(), /nothing new to batch; 1 already judged/u);
  f.open(2);
  assert.equal((await f.plan(12)).outputs["has_batch"], "true");
  assert.deepEqual(f.numbers(), [2]);
  await f.finalize(12, GREEN);
  assert.equal((await f.plan(13, [1])).outputs["has_batch"], "true");
  await f.finalize(13, GREEN, { prNumbers: [1] });
  f.moveMain();
  await f.plan(14);
  assert.deepEqual(f.numbers(), [1, 2]);
});

void test("a green batch is not certifiable when live admission or main changed", async (t) => {
  const f = fixture(t);
  f.open(1);
  const [held] = f.pulls;
  assert.ok(held);
  await f.plan(10);
  f.pulls[0] = { ...held, labels: ["land", "HOLD"] };
  assert.deepEqual(await f.finalize(10, GREEN), ["GREEN but NOT certifiable", "- #1: hold-label"]);
  f.pulls[0] = held;
  f.open(2);
  await f.plan(11);
  assert.deepEqual(f.numbers(), [1, 2]);
  f.pulls.pop();
  const newMain = f.moveMain();
  assert.deepEqual(await f.finalize(11, GREEN), [
    "GREEN but NOT certifiable",
    "- #2: closed, or head or base moved",
    "- main moved during validation",
  ]);
  assert.equal(f.branches(), "");
  assert.equal((await f.plan(12)).outputs["base_sha"], newMain);
  assert.deepEqual(f.numbers(), [1]);
});

void test("exit 137 is retried once by the next turn and then backs off", async (t) => {
  const f = fixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  f.fail(OOM);
  assert.match((await f.finalize(10, RED)).join(), /^RETRY once.*environment/u);
  assert.equal(f.active().infraRetries, 1);
  assert.equal(f.branches(), "refs/heads/land/shadow-s10");
  assert.deepEqual(f.effects, []);
  f.runs.set(10, { status: "completed", run_attempt: 1 });
  assert.equal((await f.plan(11)).outputs["has_batch"], "false");
  assert.deepEqual(f.effects, ["rerun 10"]);
  f.runs.set(10, { status: "pending", run_attempt: 2 });
  assert.match((await f.plan(12)).lines.join(), /still runs in 10/u);
  assert.match((await f.finalize(10, RED)).join(), /^BACKOFF.*no pull is blamed/u);
  assert.equal(f.active().notBeforeMs, T0 + 300_000);
  assert.deepEqual(f.active().requeueCounts, {});
  f.runs.set(10, { status: "completed", run_attempt: 2 });
  assert.match((await f.plan(13)).lines.join(), /backing off/u);
  f.advance(300_000);
  assert.equal((await f.plan(14)).outputs["batch_id"], "s14");
  assert.equal(f.branches(), "refs/heads/land/shadow-s14");
  assert.deepEqual(f.effects, ["rerun 10"]);
});

void test("replans when GitHub refuses the rerun and stops when its answer is lost", async (t) => {
  const f = fixture(t);
  f.open(1);
  await f.plan(10);
  f.fail(OOM);
  await f.finalize(10, RED);
  f.runs.set(10, { status: "completed", run_attempt: 1 });
  f.rejectRerun(new GitHubError(0, "socket hang up"));
  await assert.rejects(f.plan(11), /socket hang up/u);
  assert.equal(f.active().batchId, "s10");
  f.rejectRerun(new GitHubError(403, "too old"));
  assert.equal((await f.plan(12)).outputs["batch_id"], "s12");
});

void test("a defect records the bisection, keeps the ledger and blames one batch", async (t) => {
  const f = fixture(t);
  for (const number of [1, 2, 3, 4]) f.open(number);
  await f.plan(10);
  const requeueCounts = { [`9:${"a".repeat(40)}`]: 2 };
  f.store({ requeueCounts });
  const { candidateSha } = f.active();
  const middle = f.run(f.repo, "rev-parse", `${candidateSha}~2`);
  f.fail(job({ name: "typescript / ts-bridge /home/runner/work/x" }));
  const text = (await f.finalize(10, RED, { bisectDepth: 1 })).join("\n");
  assert.match(text, /FAIL: functional-defect in batch s10 \(#1, #2, #3, #4\)/u);
  assert.ok(text.includes(`probe ${middle} with prefix #1, #2, then suffix #3, #4`), text);
  const oldBase = f.tipOf("main");
  assert.ok(
    text.includes(`-f pr_numbers=1,2 -f bisect_depth=2 -f base_sha=${oldBase} -f probe_tree=`),
    text,
  );
  assert.match(text, /Job: https:\/\/github\.test\/job\/1/u);
  assert.doesNotMatch(text, /\/home\/runner/u);
  assert.equal(f.wal()?.batchId, null);
  assert.deepEqual(f.wal()?.requeueCounts, requeueCounts);
  assert.equal(f.branches(), "");
  const probe = await f.plan(11, [1, 2], 2, { expectedBaseSha: oldBase });
  assert.equal(probe.outputs["candidate_sha"], middle);
  assert.deepEqual(f.active().requeueCounts, requeueCounts);
  assert.match((await f.finalize(11, RED, { bisectDepth: 5 })).join(), /depth-exceeded/u);
  await f.plan(12, [1], 3);
  assert.match((await f.finalize(12, RED, { bisectDepth: 3 })).join(), /eject-single #1/u);
  f.moveMain();
  const stale = await f.plan(13, [1, 2], 2, { expectedBaseSha: oldBase });
  assert.deepEqual(stale.outputs, { has_batch: "false" });
  assert.match(stale.lines.join(), /main advanced from/u);
  assert.equal(f.branches(), "");
});

void test("a red batch is judged only while it is still certifiable", async (t) => {
  const f = fixture(t);
  f.open(1);
  const second = f.open(2);
  f.fail(job());
  await f.plan(10);
  f.pulls[1] = { ...second, labels: ["land", "hold"] };
  assert.match((await f.finalize(10, RED)).join(), /FAIL: functional-defect/u);
  f.pulls[1] = second;
  assert.equal((await f.plan(11)).outputs["has_batch"], "true");
  assert.deepEqual(f.numbers(), [1, 2]);
  await f.finalize(11, RED);
  assert.match((await f.plan(12)).lines.join(), /nothing new to batch; 2 already judged/u);
});

void test("recovers a crashed batch and never duplicates a running one", async (t) => {
  const f = fixture(t);
  f.open(1);
  await f.plan(10);
  f.runs.set(10, { status: "in_progress", run_attempt: 1 });
  f.moveMain();
  const waiting = await f.plan(11);
  assert.match(waiting.lines.join(), /still runs in 10/u);
  assert.equal(f.active().batchId, "s10");
  f.runs.set(10, { status: "completed", run_attempt: 1 });
  assert.equal((await f.plan(12)).outputs["batch_id"], "s12");
  assert.equal(f.branches(), "refs/heads/land/shadow-s12");
  assert.equal((await f.plan(13)).outputs["batch_id"], "s13");
  assert.deepEqual(f.effects, []);
});

void test("finds the run of a WAL that lost its run id", async (t) => {
  const f = fixture(t);
  f.open(1);
  await f.plan(10);
  const { refSha } = readWal(f.repo, "origin");
  const { validationRunId, ...rest } = f.active();
  assert.equal(validationRunId, 10);
  writeWalCas(f.repo, "origin", rest, refSha);
  f.runs.set(77, { status: "in_progress", run_attempt: 1 });
  assert.match((await f.plan(11)).lines.join(), /still runs in 77/u);
});

void test("clears a batch that already reached main", async (t) => {
  const f = fixture(t);
  f.open(1);
  await f.plan(10);
  f.pulls.pop();
  const { baseSha } = f.active();
  f.setBranch("land/shadow-s10", baseSha);
  f.store({ candidateSha: baseSha });
  f.runs.set(10, { status: "completed", run_attempt: 1 });
  assert.equal((await f.plan(11)).outputs["has_batch"], "false");
  assert.equal(f.wal()?.batchId, null);
  assert.equal(f.branches(), "");
});

void test("leaves live batches and stale finalizers alone", async (t) => {
  const f = fixture(t);
  f.open(1);
  await f.plan(10);
  const other = await f.finalize(10, GREEN, { candidateSha: "d".repeat(40) });
  assert.match(other.join(), /no longer active/u);
  f.store({ tempBranch: "land/live-1" });
  const before = f.wal();
  assert.match((await f.plan(11)).lines.join(), /not a shadow batch/u);
  assert.match((await f.finalize(10, GREEN)).join(), /no longer active/u);
  assert.deepEqual(f.wal(), before);
  const { refSha } = readWal(f.repo, "origin");
  assert.ok(before);
  writeWalCas(f.repo, "origin", idleWal(before), refSha);
  assert.match((await f.finalize(10, GREEN)).join(), /no longer active/u);
});

void test("never takes over or deletes a branch that the batch did not create", async (t) => {
  const f = fixture(t);
  f.open(1);
  const foreign = f.tipOf("main");
  f.setBranch("land/shadow-s10", foreign);
  await assert.rejects(f.plan(10), /land\/shadow-s10/u);
  const { candidate_sha: candidate = "" } = (await f.plan(11)).outputs;
  assert.equal(f.tipOf("land/shadow-s10"), foreign);
  await f.finalize(11, GREEN);
  assert.equal(f.branches(), "refs/heads/land/shadow-s10");
  f.setBranch("land/shadow-s12", candidate);
  await assert.rejects(f.plan(12, [1]), /already exists/u);
  assert.equal(f.tipOf("land/shadow-s12"), candidate);
});

void test("a branch that someone else moves is kept and does not stall the queue", async (t) => {
  const f = fixture(t);
  f.open(1);
  const foreign = f.tipOf("main");
  await f.plan(10);
  f.setBranch("land/shadow-s10", foreign);
  f.runs.set(10, { status: "completed", run_attempt: 1 });
  assert.equal((await f.plan(11)).outputs["batch_id"], "s11");
  f.setBranch("land/shadow-s11", foreign);
  assert.match((await f.finalize(11, GREEN)).join(), /^PASS/u);
  assert.equal(f.wal()?.batchId, null);
  await f.plan(12, [1]);
  f.run(f.bare, "update-ref", "-d", "refs/heads/land/shadow-s12");
  assert.match((await f.finalize(12, GREEN)).join(), /^PASS/u);
  assert.equal(f.tipOf("land/shadow-s10"), foreign);
  assert.equal(f.tipOf("land/shadow-s11"), foreign);
});

void test("a delete that loses a race is ignored and any other failure is not", async (t) => {
  const f = fixture(t);
  f.open(1);
  const foreign = f.tipOf("main");
  const updateRef = `git --git-dir='${f.bare}' update-ref`;
  for (const [runId, change] of [
    [10, `refs/heads/land/shadow-s10 ${foreign}`],
    [11, "-d refs/heads/land/shadow-s11"],
  ] as const) {
    f.beforePush("");
    await f.plan(runId, [1]);
    f.beforePush(`${updateRef} ${change}`);
    assert.match((await f.finalize(runId, GREEN)).join(), /^PASS/u);
    assert.equal(f.wal()?.batchId, null);
  }
  assert.equal(f.branches(), "refs/heads/land/shadow-s10");
  assert.equal(f.tipOf("land/shadow-s10"), foreign);
  f.beforePush("");
  await f.plan(12, [1]);
  f.beforePush('[ -e "$0.failed" ] || { touch "$0.failed"; exit 1; }');
  await assert.rejects(f.finalize(12, GREEN), /remote/u);
  assert.equal(f.active().batchId, "s12");
});

void test("does not certify a pull request whose base left the batch", async (t) => {
  const f = fixture(t);
  const first = f.open(1);
  await f.plan(10);
  f.open(2);
  f.pulls[0] = { ...first, baseRef: "b2" };
  const moved = ["GREEN but NOT certifiable", "- #1: closed, or head or base moved"];
  assert.deepEqual(await f.finalize(10, GREEN), moved);
  f.pulls.splice(0, 2, first);
  const child = f.open(3, { baseRef: "b1" });
  const childMoved = moved[1]?.replace("#1", "#3");
  await f.plan(11);
  assert.deepEqual(f.numbers(), [1, 3]);
  f.pulls[1] = { ...child, baseRef: "main" };
  assert.deepEqual(await f.finalize(11, GREEN), [moved[0], childMoved]);
  f.pulls[1] = child;
  await f.plan(12);
  f.pulls[0] = { ...first, number: 4 };
  assert.deepEqual(await f.finalize(12, GREEN), [...moved, childMoved]);
});

void test("judged pull requests free the batch cap but stay below new stacked ones", async (t) => {
  const f = fixture(t);
  const labels = ["land-urgent"];
  const cap = DEFAULT_CONFIG.urgentMaxBatch;
  const firstBatch = Array.from({ length: cap }, (_, i) => i + 1);
  for (const number of [...firstBatch, cap + 1]) f.open(number, { labels });
  await f.plan(10);
  assert.deepEqual(f.numbers(), firstBatch);
  await f.finalize(10, GREEN);
  assert.equal((await f.plan(11)).outputs["has_batch"], "true");
  assert.deepEqual(f.numbers(), [cap + 1]);
  await f.finalize(11, GREEN);
  f.open(cap + 2, { labels, baseRef: "b1" });
  await f.plan(12);
  assert.deepEqual(f.numbers(), [1, cap + 2]);
});

void test("pull requests that cannot merge do not hold the cap", async (t) => {
  const f = fixture(t);
  const labels = ["land-urgent"];
  const cap = DEFAULT_CONFIG.urgentMaxBatch;
  const conflicting = Array.from({ length: cap }, (_, i) => i + 1);
  for (const number of conflicting) f.open(number, { labels, file: "taken" });
  f.open(cap + 1, { labels });
  f.moveMain("taken");
  const { lines } = await f.plan(10);
  assert.deepEqual(f.numbers(), [cap + 1]);
  for (const number of conflicting)
    assert.ok(lines.includes(`- #${number} eject: conflicts-with-base ["taken"]`), lines.join());
});

void test("a stack deeper than the cap does not block the next pull request", async (t) => {
  const f = fixture(t);
  const labels = ["land-urgent"];
  const cap = DEFAULT_CONFIG.urgentMaxBatch;
  const firstBatch = Array.from({ length: cap }, (_, i) => i + 1);
  f.open(1, { labels });
  for (let number = 2; number <= cap + 1; number += 1)
    f.open(number, { labels, baseRef: `b${number - 1}` });
  f.open(cap + 2, { labels });
  await f.plan(10);
  assert.deepEqual(f.numbers(), firstBatch);
  await f.finalize(10, GREEN);
  const { lines } = await f.plan(11);
  assert.deepEqual(f.numbers(), [cap + 2]);
  assert.match(lines.join(), new RegExp(`#${cap + 1} defer: stack-over-batch-cap`, "u"));
});

void test("a batch planned by a later run attempt still gets its one retry", async (t) => {
  const f = fixture(t);
  f.open(1, { labels: [] });
  await f.plan(10, [1], 0, { runAttempt: 2 });
  assert.equal(f.active().attempt, 2);
  assert.equal("shadowSelection" in f.active(), false);
  f.runs.set(10, { status: "in_progress", run_attempt: 2 });
  assert.match((await f.plan(11)).lines.join(), /still runs in 10/u);
  assert.deepEqual(f.effects, []);
  f.fail(OOM);
  await f.finalize(10, RED, { prNumbers: [1] });
  f.runs.set(10, { status: "completed", run_attempt: 2 });
  await f.plan(11);
  assert.deepEqual(f.effects, ["rerun 10"]);
  f.runs.set(10, { status: "completed", run_attempt: 3 });
  await f.plan(12);
  assert.deepEqual(f.effects, ["rerun 10"]);
  assert.equal(f.wal()?.batchId, null);
});

void test("the command writes the job outputs and never prints the token", (t) => {
  const f = fixture(t);
  const { number, title, body, headSha, headRef, baseRef } = f.open(1);
  const threads = { nodes: [], pageInfo: { hasNextPage: false, endCursor: "" } };
  const flags = { state: "OPEN", isDraft: false, isFork: false };
  const node = { number, title, body, headSha, headRef, baseRef, ...flags, reviewThreads: threads };
  const labels = { nodes: [{ name: "land" }] };
  const nodes = [{ ...node, labels, timelineItems: { nodes: [] } }];
  const data = { repository: { pullRequests: { ...threads, nodes } } };
  const stub = `globalThis.fetch = async (url) => {
    if (String(url) !== "https://api.github.com/graphql") throw new Error("unexpected " + url);
    if (process.env.LEAK) return new Response(process.env.LEAK, { status: 401 });
    return Response.json(${JSON.stringify({ data })});
  };`;
  const out = join(f.repo, "../out");
  const summary = join(f.repo, "../summary");
  const command = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(stub)}`,
        join(import.meta.dirname, "coordinator.ts"),
        ...args,
        "--mode=shadow",
      ],
      {
        cwd: f.repo,
        encoding: "utf8",
        stdio: "pipe",
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "o/r",
          GITHUB_RUN_ID: "10",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_OUTPUT: out,
          GITHUB_STEP_SUMMARY: summary,
          GH_TOKEN: "app-secret",
          ACTIONS_TOKEN: "job-secret",
        },
      },
    );
  const planned = command("plan", "--batch-id=", "--pr-numbers=", "--bisect-depth=0");
  const { baseSha, candidateSha } = f.active();
  const written = readFileSync(out, "utf8");
  const expected = ["has_batch=true", "batch_id=10-1", `base_sha=${baseSha}`];
  for (const row of [...expected, `candidate_sha=${candidateSha}`])
    assert.ok(written.split("\n").includes(row), row);
  const results = Object.entries(GREEN).map(([suite, result]) => `--${suite}=${result}`);
  const ids = ["--batch-id=10-1", `--candidate-sha=${candidateSha}`];
  const judged = command("finalize", ...ids, ...results);
  assert.match(judged, /PASS \(would certify & push\)/u);
  assert.equal(readFileSync(summary, "utf8"), `${planned.slice(0, -1)}${judged.slice(0, -1)}`);
  assert.doesNotMatch(planned + judged, /app-secret|job-secret/u);
  assert.equal(f.wal()?.batchId, null);
  const basic = Buffer.from("x-access-token:app-secret").toString("base64");
  process.env["LEAK"] = `AUTHORIZATION: basic ${basic} job-secret`;
  t.after(() => delete process.env["LEAK"]);
  assert.throws(
    () => command("plan"),
    ({ stderr }: { stderr: string }) =>
      /AUTHORIZATION: basic \*\*\* \*\*\*/u.test(stderr) &&
      ![basic, "app-secret", "job-secret"].some((secret) => stderr.includes(secret)),
  );
});
