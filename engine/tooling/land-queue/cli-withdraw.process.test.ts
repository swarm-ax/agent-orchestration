import assert from "node:assert/strict";
import { test } from "node:test";

import { runCli, type CliDeps } from "./cli.ts";
import { job, RED } from "./coordinator-harness.process.test.ts";
import { DONE, liveFixture } from "./live-harness.process.test.ts";
import { readWal } from "./state.ts";
import { restStubs } from "./wait-fixture.ts";

const CANCELLED = {
  validate: "cancelled",
  "typescript-unit": "failure",
  typescript: "cancelled",
  "native-engine": "cancelled",
} as const;

function cliFor(f: ReturnType<typeof liveFixture>) {
  const lines: string[] = [];
  const cancelledRuns: number[] = [];
  const wakes: string[] = [];
  const github: CliDeps["github"] = {
    ...restStubs,
    pullStatusRest: () => assert.fail("unexpected status read"),
    failureCommentsRest: () => assert.fail("unexpected failure comment read"),
    postStatus: () => Promise.resolve(null),
    setBody: () => Promise.resolve(null),
    addLabel: () => Promise.resolve(null),
    unresolvedThreadCount: () => Promise.resolve(0),
    queuedAtRest: () => Promise.resolve(1),
    pullRest: async (number) => ({ ...(await f.deps.github.pull(number)), baseSha: f.tip() }),
    openPullsRest: () => f.deps.github.openPulls(),
    removeLabel: (number, label) => f.deps.github.removeLabel(number, label),
    wakeWorkflow: (file, ref) => {
      wakes.push(`${file}:${ref}`);
      return Promise.resolve("dispatched" as const);
    },
    runJobsRest: () =>
      Promise.resolve([
        {
          id: 1,
          name: "plan",
          status: "completed",
          conclusion: "success",
          startedAt: null,
          completedAt: null,
        },
        {
          id: 2,
          name: "typescript / ts-bridge",
          status: "in_progress",
          conclusion: null,
          startedAt: null,
          completedAt: null,
        },
      ]),
    findDispatchedRun: (file, ref, match) => f.deps.github.findDispatchedRun(file, ref, match),
    workflowRunRest: async (id) => {
      const run = await f.deps.actions.run(id);
      return run === undefined
        ? undefined
        : { id, status: run.status, conclusion: run.conclusion ?? null };
    },
    cancelRun: async (id) => {
      cancelledRuns.push(id);
      await f.deps.github.cancelRun(id);
    },
  };
  return {
    lines,
    cancelledRuns,
    wakes,
    run: (...argv: string[]) =>
      runCli(argv, {
        env: {},
        repo: "o/r",
        github,
        readState: () => readWal(f.repo, "origin").wal,
        now: f.deps.now,
        out: (line) => void lines.push(line),
      }),
  };
}

void test("e2e: withdraw cancels empty active batch without mutating WAL, then next plan clears it and batches waiting PRs", async (t) => {
  for (const runCertifyAfterCancel of [true, false]) {
    const f = liveFixture(t);
    f.open(3815);
    await f.plan(10);
    f.open(3816);
    f.open(3817);
    if (!runCertifyAfterCancel) f.store({ infraRetries: 1 });
    f.runs.set(10, { status: "in_progress", run_attempt: 1 });

    const cli = cliFor(f);
    assert.equal(await cli.run("withdraw", "3815"), 0);
    assert.deepEqual(cli.cancelledRuns, [10]);
    assert.deepEqual(cli.wakes, ["land-queue.yml:main"]);
    assert.deepEqual(cli.lines, [
      "withdrawn: #3815",
      "cancelled: batch b10 run 10 (all PRs withdrawn)",
      "dispatched: land-queue.yml ref=main",
    ]);
    // Publisher safety: cli.ts never mutates the WAL branch directly.
    assert.equal(f.active().batchId, "b10");
    assert.ok(f.refs().includes("land/batch-b10"));

    if (runCertifyAfterCancel) {
      f.fail(job({ name: "typescript-unit / ts-unit-and-gates" }));
      const report = await f.finalize(10, CANCELLED);
      assert.match(report, /^REPLAN on the next turn: no member is still queued in batch b10/u);
      assert.equal(f.active().notBeforeMs, undefined);
      assert.deepEqual(f.comments, []);
    }

    f.runs.set(10, { ...DONE, conclusion: "cancelled" });
    const next = await f.plan(11);
    assert.equal(next.outputs["has_batch"], "true");
    assert.equal(next.outputs["batch_id"], "b11");
    assert.deepEqual(
      f.active().pulls.map((pull) => pull.number),
      [3816, 3817],
    );
    assert.ok(!f.refs().includes("land/batch-b10"));
    assert.ok(f.refs().includes("land/batch-b11"));
    assert.equal(f.events().filter((event) => event.startsWith("rerun ")).length, 0);
    assert.deepEqual(f.wal()?.requeueCounts, {});
    assert.deepEqual(f.comments, []);
  }
});

void test("e2e: withdrawing sole PR in lane-1 probe cancels only lane 1 and lets waiting PRs start after completion", async (t) => {
  const f = liveFixture(t);
  f.open(3814);
  f.open(3815);
  await f.plan(10);
  f.fail(job());
  await f.finalize(10, RED);
  f.runs.set(11, { status: "in_progress", run_attempt: 1 });
  f.runs.set(12, { status: "in_progress", run_attempt: 1 });
  const { batchId, prNumbers, bisectDepth } = await f.probe(11, 0);
  const left = { lane: 0 as const, batchId, prNumbers, bisectDepth };
  await f.probe(12, 1);
  f.open(3816);
  f.open(3817);

  const cli = cliFor(f);
  assert.equal(await cli.run("withdraw", "3815"), 0);
  assert.deepEqual(cli.cancelledRuns, [12]);
  assert.deepEqual(cli.wakes, ["land-queue.yml:main"]);
  assert.deepEqual(f.lanes(), [0, 1]);

  // Lane 1 finishes as cancelled while lane 0 is still running: plan clears lane 1 without touching lane 0.
  f.runs.set(12, { ...DONE, conclusion: "cancelled" });
  const mid = await f.plan(13);
  assert.equal(mid.outputs["has_batch"], "false");
  assert.match(mid.lines.join("\n"), /still runs in 11/u);
  assert.deepEqual(f.lanes(), [0]);

  // Lane 0 lands; next turn batches waiting PRs [3816, 3817].
  await f.finalize(11, undefined, left);
  assert.equal(f.wal()?.batchId, null);
  const next = await f.plan(14);
  assert.equal(next.outputs["batch_id"], "b14");
  assert.deepEqual(
    f.active().pulls.map((pull) => pull.number),
    [3816, 3817],
  );
});
