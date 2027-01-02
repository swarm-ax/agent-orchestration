import assert from "node:assert/strict";
import { test } from "node:test";

import {
  activeWal,
  CREATED,
  harness,
  job,
  member,
  NOW,
  OTHER,
  probeSlot,
  pull,
  TOKEN,
} from "./cli-withdraw-fixture.ts";
import type { QueueWal } from "./state.ts";

void test("single-PR active batch: withdraw cancels obsolete run, prints status, and wakes", async () => {
  const wal = activeWal("n53274617450-1-R", [member(3815)], { validationRunId: 53275217022 });
  const h = harness({
    wal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 53275217022: { id: 53275217022, status: "in_progress", conclusion: null } },
    jobs: {
      53275217022: [
        job(1, "plan", "completed", "success"),
        job(2, "typescript-unit / ts-unit-and-gates", "completed", "failure"),
        job(3, "typescript / ts-bridge", "in_progress", null),
      ],
    },
  });

  assert.equal(await h.run("withdraw", "3815"), 0);
  assert.deepEqual(h.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/runs/53275217022/cancel",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);
  assert.deepEqual(h.lines, [
    "withdrawn: #3815",
    "cancelled: batch n53274617450-1-R run 53275217022 (all PRs withdrawn)",
    "dispatched: land-queue.yml ref=main",
  ]);
});

void test("multi-PR active batch: does not cancel while sibling stays queued, cancels on last withdrawal", async () => {
  const wal = activeWal("b100", [member(100), member(101)], { validationRunId: 777 });
  const h = harness({
    wal,
    pulls: [pull(100, ["land"]), pull(101, ["land-urgent"]), pull(102, ["land"])],
    runs: { 777: { id: 777, status: "in_progress", conclusion: null } },
  });

  assert.equal(await h.run("withdraw", "100"), 0);
  assert.deepEqual(h.writes, ["DELETE issues/100/labels/land"]);
  assert.deepEqual(h.lines, ["withdrawn: #100"]);

  assert.equal(await h.run("withdraw", "101"), 0);
  assert.deepEqual(h.writes, [
    "DELETE issues/100/labels/land",
    "DELETE issues/101/labels/land-urgent",
    "POST actions/runs/777/cancel",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);
  assert.deepEqual(h.lines, [
    "withdrawn: #100",
    "withdrawn: #101",
    "cancelled: batch b100 run 777 (all PRs withdrawn)",
    "dispatched: land-queue.yml ref=main",
  ]);
});

void test("parallel v2 probes: withdrawing last member of lane 1 cancels ONLY lane 1 run", async () => {
  const wal: QueueWal = {
    version: 2,
    probes: [probeSlot(0, "n9-1-L", 20, [member(100)]), probeSlot(1, "n9-1-R", 21, [member(3815)])],
    requeueCounts: {},
    updatedAt: NOW - 60_000,
  };
  const h = harness({
    wal,
    pulls: [pull(100, ["land"]), pull(3815, ["land"]), pull(3816, ["land"])],
    runs: {
      20: { id: 20, status: "in_progress", conclusion: null },
      21: { id: 21, status: "in_progress", conclusion: null },
    },
  });

  assert.equal(await h.run("withdraw", "3815"), 0);
  assert.deepEqual(h.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/runs/21/cancel",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);
  assert.deepEqual(h.lines, [
    "withdrawn: #3815",
    "cancelled: batch n9-1-R run 21 (all PRs withdrawn)",
    "dispatched: land-queue.yml ref=main",
  ]);
});

void test("skips cancel safely when certify-and-land is already running or queued", async () => {
  const wal = activeWal("b200", [member(3815)], { validationRunId: 888 });
  for (const status of ["queued", "in_progress"] as const) {
    const h = harness({
      wal,
      pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
      runs: { 888: { id: 888, status: "in_progress", conclusion: null } },
      jobs: {
        888: [
          job(1, "plan", "completed", "success"),
          job(2, "validate / check", "completed", "success"),
          job(3, "certify-and-land", status, null),
        ],
      },
    });

    assert.equal(await h.run("withdraw", "3815"), 0);
    assert.deepEqual(h.writes, ["DELETE issues/3815/labels/land"]);
    assert.deepEqual(h.lines, [
      "withdrawn: #3815",
      "note: batch b200 run 888 already reached certify-and-land; skipping cancel",
    ]);
  }
});

void test("F1: incomplete job list fails closed and does not cancel the run", async () => {
  const wal = activeWal("b-short-jobs", [member(3815)], { validationRunId: 701 });
  const h = harness({
    wal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 701: { id: 701, status: "in_progress", conclusion: null } },
    jobs: { 701: { total_count: 2, jobs: [job(1, "plan", "completed", "success")] } },
  });

  assert.equal(await h.run("withdraw", "3815"), 0);
  assert.deepEqual(h.writes, ["DELETE issues/3815/labels/land"]);
  assert.match(
    h.lines[1] ?? "",
    /incomplete job list.*skipping cancel.*gh run view 701 --repo o\/r/u,
  );

  // Also verify multi-page job list succeeds when all pages reach total_count without a publisher job.
  const pagedWal = activeWal("b-paged-jobs", [member(3815)], { validationRunId: 702 });
  const paged = harness({
    wal: pagedWal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 702: { id: 702, status: "in_progress", conclusion: null } },
    jobs: {
      702: (page) =>
        page === 1
          ? {
              total_count: 101,
              jobs: Array.from({ length: 100 }, (_, i) => job(i + 1, `shard-${i + 1}`)),
            }
          : { total_count: 101, jobs: [job(101, "typescript / check")] },
    },
  });
  assert.equal(await paged.run("withdraw", "3815"), 0);
  assert.ok(paged.writes.includes("POST actions/runs/702/cancel"));
});

void test("F2: ambiguous or imprecise run match without validationRunId fails closed without cancelling", async () => {
  const { validationRunId: _omitted, ...ambiguousWal } = activeWal("n12-1-L", [member(3815)]);
  const recent = new Date(NOW - 30_000).toISOString();
  const ambiguous = harness({
    wal: ambiguousWal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    workflowRuns: [
      {
        id: 501,
        status: "in_progress",
        conclusion: null,
        display_title: "ao-land-queue n12-1-L",
        created_at: recent,
        head_sha: OTHER,
      },
      {
        id: 502,
        status: "queued",
        conclusion: null,
        display_title: "ao-land-queue n12-1-L",
        created_at: recent,
        head_sha: OTHER,
      },
    ],
    runs: {
      501: { id: 501, status: "in_progress", conclusion: null },
      502: { id: 502, status: "queued", conclusion: null },
    },
  });

  assert.equal(await ambiguous.run("withdraw", "3815"), 0);
  assert.deepEqual(ambiguous.writes, ["DELETE issues/3815/labels/land"]);
  assert.match(ambiguous.lines[1] ?? "", /ambiguous active runs.*501, 502.*skipping cancel/u);

  // Imprecise titles (prefix overlap, slash suffix, backoff wake) must never match batch n12-1.
  const { validationRunId: _omitted2, ...prefixWal } = activeWal("n12-1", [member(3815)]);
  const imprecise = harness({
    wal: prefixWal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    workflowRuns: [
      {
        id: 503,
        status: "in_progress",
        conclusion: null,
        display_title: "ao-land-queue n12-1-L",
        created_at: recent,
        head_sha: OTHER,
      },
      {
        id: 504,
        status: "in_progress",
        conclusion: null,
        display_title: "ao-land-queue n12-1/extra",
        created_at: recent,
        head_sha: OTHER,
      },
      {
        id: 505,
        status: "waiting",
        conclusion: null,
        display_title: "ao-land-queue-backoff n12-1",
        created_at: recent,
        head_sha: OTHER,
      },
    ],
  });
  assert.equal(await imprecise.run("withdraw", "3815"), 0);
  assert.deepEqual(imprecise.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);
});

void test("F3: wake still dispatches when the just-cancelled run is still reported queued", async () => {
  const wal = activeWal("b10", [member(3815)], { validationRunId: 10 });
  const h = harness({
    wal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 10: { id: 10, status: "queued", conclusion: null } },
    jobs: { 10: [] },
    workflowRuns: [
      {
        id: 10,
        status: "queued",
        conclusion: null,
        display_title: "ao-land-queue b10",
        created_at: CREATED,
        head_sha: OTHER,
      },
    ],
  });

  assert.equal(await h.run("withdraw", "3815"), 0);
  assert.deepEqual(h.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/runs/10/cancel",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);
  assert.deepEqual(h.lines, [
    "withdrawn: #3815",
    "cancelled: batch b10 run 10 (all PRs withdrawn)",
    "dispatched: land-queue.yml ref=main",
  ]);

  // A separate queued run (id 99) still suppresses a duplicate wake dispatch.
  const otherQueued = harness({
    wal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 10: { id: 10, status: "queued", conclusion: null } },
    jobs: { 10: [] },
    workflowRuns: [
      {
        id: 10,
        status: "queued",
        conclusion: null,
        display_title: "ao-land-queue b10",
        created_at: CREATED,
        head_sha: OTHER,
      },
      {
        id: 99,
        status: "queued",
        conclusion: null,
        display_title: "ao-land-queue 99-1",
        created_at: CREATED,
        head_sha: OTHER,
      },
    ],
  });
  assert.equal(await otherQueued.run("withdraw", "3815"), 0);
  assert.deepEqual(otherQueued.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/runs/10/cancel",
  ]);
});

void test("F4: HTTP 409 from cancelRun reports a non-cancelled note instead of false cancelled output", async () => {
  const raced = harness({
    wal: activeWal("b-409", [member(3815)], { validationRunId: 409 }),
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 409: { id: 409, status: "in_progress", conclusion: null } },
    cancelStatus: { 409: 409 },
  });

  assert.equal(await raced.run("withdraw", "3815"), 0);
  assert.deepEqual(raced.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/runs/409/cancel",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);
  assert.ok(!raced.lines.some((line) => line.startsWith("cancelled:")), raced.lines.join("\n"));
  assert.deepEqual(raced.lines, [
    "withdrawn: #3815",
    "note: batch b-409 run 409 already completed or could not be cancelled (409)",
    "dispatched: land-queue.yml ref=main",
  ]);
});

void test("respects armed backoff: does not dispatch a wake that could clobber the timer", async () => {
  const wal = activeWal("b-backoff", [member(3815)], {
    validationRunId: 901,
    notBeforeMs: NOW + 300_000,
  });
  const running = harness({
    wal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 901: { id: 901, status: "in_progress", conclusion: null } },
  });
  assert.equal(await running.run("withdraw", "3815"), 0);
  assert.deepEqual(running.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/runs/901/cancel",
  ]);
  assert.deepEqual(running.lines, [
    "withdrawn: #3815",
    "cancelled: batch b-backoff run 901 (all PRs withdrawn)",
  ]);

  const completed = harness({
    wal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 901: { id: 901, status: "completed", conclusion: "failure" } },
  });
  assert.equal(await completed.run("withdraw", "3815"), 0);
  assert.deepEqual(completed.writes, ["DELETE issues/3815/labels/land"]);
  assert.deepEqual(completed.lines, ["withdrawn: #3815"]);
});

void test("degrades cleanly on completed run, missing runId fallback, unavailable readState, and read errors", async () => {
  // 1. Run already completed -> skips cancel, still wakes for waiting PRs
  const done = harness({
    wal: activeWal("b-done", [member(3815)], { validationRunId: 401 }),
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 401: { id: 401, status: "completed", conclusion: "failure" } },
  });
  assert.equal(await done.run("withdraw", "3815"), 0);
  assert.deepEqual(done.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);

  // 2. Missing validationRunId with unambiguous active match -> cancels and wakes
  const { validationRunId: _omitted, ...withoutRunId } = activeWal("b-missing", [member(3815)]);
  const found = harness({
    wal: withoutRunId,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    workflowRuns: [
      {
        id: 555,
        status: "in_progress",
        conclusion: null,
        display_title: "ao-land-queue b-missing",
        created_at: new Date(NOW - 30_000).toISOString(),
        head_sha: OTHER,
      },
    ],
    runs: { 555: { id: 555, status: "in_progress", conclusion: null } },
  });
  assert.equal(await found.run("withdraw", "3815"), 0);
  assert.deepEqual(found.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/runs/555/cancel",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);

  // 3. Missing validationRunId and no dispatched run found -> degrades cleanly and wakes for waiting PRs
  const notFound = harness({
    wal: withoutRunId,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    workflowRuns: [],
  });
  assert.equal(await notFound.run("withdraw", "3815"), 0);
  assert.deepEqual(notFound.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);

  // 4. readState throws -> warns and degrades cleanly without failing withdraw
  const unreadable = harness({
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    readState: () => {
      throw new Error(`git fetch failed ${TOKEN}`);
    },
  });
  assert.equal(await unreadable.run("withdraw", "3815"), 0);
  assert.deepEqual(unreadable.writes, ["DELETE issues/3815/labels/land"]);
  assert.match(unreadable.lines[1] ?? "", /^warning: could not read queue state/u);
  assert.ok(!unreadable.lines.join("\n").includes(TOKEN));

  // 5. openPullsRest fails when checking sibling members -> fails closed, does not cancel
  const failClosed = harness({
    wal: activeWal("b-multi", [member(100), member(101)], { validationRunId: 601 }),
    pulls: [pull(100, ["land"]), pull(101, [])],
    failOpenPulls: true,
  });
  assert.equal(await failClosed.run("withdraw", "100"), 0);
  assert.deepEqual(failClosed.writes, ["DELETE issues/100/labels/land"]);
  assert.match(failClosed.lines[1] ?? "", /^warning: could not verify remaining members/u);

  // 6. job list read fails -> fails closed (cannot verify publisher safety), warns with action
  const jobsFail = harness({
    wal: activeWal("b-jobs", [member(3815)], { validationRunId: 602 }),
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 602: { id: 602, status: "in_progress", conclusion: null } },
    jobs: { 602: new Response("server error", { status: 502 }) },
  });
  assert.equal(await jobsFail.run("withdraw", "3815"), 0);
  assert.deepEqual(jobsFail.writes, ["DELETE issues/3815/labels/land"]);
  assert.match(jobsFail.lines[1] ?? "", /action: gh run view 602 --repo o\/r/u);

  // 7. shadow batch is never cancelled on withdraw
  const shadow = harness({
    wal: activeWal("s10", [member(3815)], { tempBranch: "land/shadow-s10", validationRunId: 603 }),
    pulls: [pull(3815, ["land"])],
    runs: { 603: { id: 603, status: "in_progress", conclusion: null } },
  });
  assert.equal(await shadow.run("withdraw", "3815"), 0);
  assert.deepEqual(shadow.writes, ["DELETE issues/3815/labels/land"]);

  // 8. cancelRun 403 degrades cleanly with warning naming manual action and does not fail withdraw
  const denied = harness({
    wal: activeWal("b-403", [member(3815)], { validationRunId: 604 }),
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 604: { id: 604, status: "in_progress", conclusion: null } },
    cancelStatus: { 604: 403 },
  });
  assert.equal(await denied.run("withdraw", "3815"), 0);
  assert.deepEqual(denied.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/runs/604/cancel",
  ]);
  assert.match(denied.lines[1] ?? "", /action: gh run cancel 604 --repo o\/r/u);

  // 9. workflowRunRest 404 treats run as gone and still wakes waiting PRs
  const gone = harness({
    wal: activeWal("b-404", [member(3815)], { validationRunId: 605 }),
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 605: new Response("Not Found", { status: 404 }) },
  });
  assert.equal(await gone.run("withdraw", "3815"), 0);
  assert.deepEqual(gone.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);
});
