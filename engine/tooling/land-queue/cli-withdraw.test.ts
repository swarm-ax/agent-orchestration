import assert from "node:assert/strict";
import { test } from "node:test";

import { runCli } from "./cli.ts";
import { createGitHub } from "./github.ts";
import type { ActiveWal, ProbeSlot, QueueWal } from "./state.ts";

const TOKEN = "ghs_secret_token";
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const CREATED = "2026-01-02T00:00:00Z";
const NOW = Date.parse("2026-01-02T00:05:00Z");

type Json = Record<string, unknown>;

const pull = (number: number, labels: string[] = [], over: Json = {}): Json => ({
  number,
  title: `PR ${number}`,
  body: `<!-- ao-land-head: ${HEAD} -->`,
  state: "open",
  draft: false,
  head: { sha: HEAD, ref: `branch-${number}`, repo: { full_name: "o/r" } },
  base: { ref: "main", sha: OTHER },
  labels: labels.map((name) => ({ name })),
  ...over,
});

const member = (number: number, headSha = HEAD) => ({
  number,
  headSha,
  originalBase: "main",
  retargeted: false,
});

const activeWal = (
  batchId: string,
  pulls: ActiveWal["pulls"],
  over: Partial<ActiveWal> = {},
): ActiveWal => ({
  version: 1,
  batchId,
  baseSha: OTHER,
  candidateSha: HEAD,
  tempBranch: `land/batch-${batchId}`,
  pulls,
  attempt: 1,
  infraRetries: 0,
  validationRunId: 53275217022,
  requeueCounts: {},
  updatedAt: NOW - 60_000,
  ...over,
});

const probeSlot = (
  lane: 0 | 1,
  batchId: string,
  runId: number,
  pulls: ProbeSlot["pulls"],
  over: Partial<ProbeSlot> = {},
): ProbeSlot => ({
  lane,
  batchId,
  baseSha: OTHER,
  candidateSha: HEAD,
  tempBranch: `land/batch-${batchId}`,
  pulls,
  attempt: 1,
  infraRetries: 0,
  validationRunId: runId,
  ...over,
});

type Job = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
};

const job = (
  id: number,
  name: string,
  status = "in_progress",
  conclusion: string | null = null,
): Job => ({
  id,
  name,
  status,
  conclusion,
  started_at: CREATED,
  completed_at: status === "completed" ? CREATED : null,
});

type RunInfo = {
  id: number;
  status: string;
  conclusion: string | null;
  display_title?: string;
  created_at?: string;
  head_sha?: string;
};

type Setup = {
  pulls?: Json[];
  wal?: QueueWal | null;
  readState?: (() => QueueWal | null) | undefined;
  runs?: Record<number, RunInfo | Response>;
  jobs?: Record<number, Job[] | Response>;
  workflowRuns?: RunInfo[];
  cancelStatus?: Record<number, number>;
  failOpenPulls?: boolean;
  now?: number;
};

function harness(setup: Setup = {}) {
  const pulls = structuredClone(setup.pulls ?? []);
  const reads: string[] = [];
  const writes: string[] = [];
  const lines: string[] = [];
  const workflowRuns = structuredClone(setup.workflowRuns ?? []);
  const runs = setup.runs ?? {};
  const jobs = setup.jobs ?? {};
  const cancelStatus = setup.cancelStatus ?? {};

  const handleWrite = (method: string, path: string): Response => {
    const deleteLabel = /^issues\/(\d+)\/labels\/(.+)$/u.exec(path);
    if (method === "DELETE" && deleteLabel) {
      const target = decodeURIComponent(deleteLabel[2] ?? "").toLowerCase();
      const found = pulls.find((item) => item["number"] === Number(deleteLabel[1]));
      if (found) {
        const current = found["labels"] as { name: string }[];
        found["labels"] = current.filter((label) => label.name.toLowerCase() !== target);
      }
      return new Response(null, { status: 204 });
    }
    const cancel = /^actions\/runs\/(\d+)\/cancel$/u.exec(path);
    if (method === "POST" && cancel) {
      const status = cancelStatus[Number(cancel[1])] ?? 202;
      return new Response(status === 202 ? null : "conflict", { status });
    }
    if (method === "POST" && path === "actions/workflows/land-queue.yml/dispatches") {
      workflowRuns.push({
        id: 99999,
        status: "queued",
        conclusion: null,
        display_title: "ao-land-queue 99999-1",
        created_at: CREATED,
        head_sha: OTHER,
      });
      return new Response(null, { status: 204 });
    }
    return assert.fail(`unexpected write: ${method} ${path}`);
  };

  const handleRead = (path: string): Response => {
    const singlePull = /^pulls\/(\d+)$/u.exec(path);
    if (singlePull) {
      const n = Number(singlePull[1]);
      return Response.json(pulls.find((item) => item["number"] === n) ?? pull(n));
    }
    if (path.startsWith("pulls?state=open&")) {
      if (setup.failOpenPulls === true) return new Response("boom", { status: 502 });
      return Response.json(pulls.filter((item) => item["state"] === "open"));
    }
    if (path.startsWith("actions/workflows/land-queue.yml/runs?"))
      return Response.json({ workflow_runs: workflowRuns });
    const runJobs = /^actions\/runs\/(\d+)\/jobs\?/u.exec(path);
    if (runJobs) {
      const answer = jobs[Number(runJobs[1])];
      if (answer instanceof Response) return answer;
      const list = answer ?? [job(1, "plan", "completed", "success"), job(2, "typescript / check")];
      return Response.json({ total_count: list.length, jobs: list });
    }
    const runInfo = /^actions\/runs\/(\d+)$/u.exec(path);
    if (runInfo) {
      const id = Number(runInfo[1]);
      const answer = runs[id];
      if (answer instanceof Response) return answer;
      return Response.json(answer ?? { id, status: "in_progress", conclusion: null });
    }
    return assert.fail(`unexpected read: GET ${path}`);
  };

  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    retryBudgetMs: 0,
    now: () => setup.now ?? NOW,
    transport: (url, init) => {
      const method = init.method ?? "GET";
      const { pathname, search } = new URL(url);
      const path = pathname.replace("/repos/o/r/", "") + search;
      (method === "GET" ? reads : writes).push(`${method} ${path}`);
      return Promise.resolve(method === "GET" ? handleRead(path) : handleWrite(method, path));
    },
  });

  const readState =
    "readState" in setup ? setup.readState : () => ("wal" in setup ? (setup.wal ?? null) : null);

  return {
    reads,
    writes,
    lines,
    run: (...argv: string[]) =>
      runCli(argv, {
        env: {},
        repo: "o/r",
        github,
        readState,
        now: () => setup.now ?? NOW,
        out: (line) => void lines.push(line),
      }),
  };
}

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

void test("degrades cleanly on completed run, 409 cancel, missing runId fallback, unavailable readState, and read errors", async () => {
  // 1. Run already completed -> skips cancel, still wakes for waiting PRs
  const doneWal = activeWal("b-done", [member(3815)], { validationRunId: 401 });
  const done = harness({
    wal: doneWal,
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 401: { id: 401, status: "completed", conclusion: "failure" } },
  });
  assert.equal(await done.run("withdraw", "3815"), 0);
  assert.deepEqual(done.writes, [
    "DELETE issues/3815/labels/land",
    "POST actions/workflows/land-queue.yml/dispatches",
  ]);

  // 2. 409 from cancelRun -> tolerated cleanly without failing withdraw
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

  // 3. Missing validationRunId -> falls back to findDispatchedRun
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

  // 4. Missing validationRunId and no dispatched run found -> degrades cleanly and wakes for waiting PRs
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

  // 5. readState throws -> warns and degrades cleanly without failing withdraw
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

  // 6. openPullsRest fails when checking sibling members -> fails closed, does not cancel
  const failClosed = harness({
    wal: activeWal("b-multi", [member(100), member(101)], { validationRunId: 601 }),
    pulls: [pull(100, ["land"]), pull(101, [])],
    failOpenPulls: true,
  });
  assert.equal(await failClosed.run("withdraw", "100"), 0);
  assert.deepEqual(failClosed.writes, ["DELETE issues/100/labels/land"]);
  assert.match(failClosed.lines[1] ?? "", /^warning: could not verify remaining members/u);

  // 7. runJobsRest fails -> fails closed (cannot verify publisher safety), warns with action
  const jobsFail = harness({
    wal: activeWal("b-jobs", [member(3815)], { validationRunId: 602 }),
    pulls: [pull(3815, ["land"]), pull(3816, ["land"])],
    runs: { 602: { id: 602, status: "in_progress", conclusion: null } },
    jobs: { 602: new Response("server error", { status: 502 }) },
  });
  assert.equal(await jobsFail.run("withdraw", "3815"), 0);
  assert.deepEqual(jobsFail.writes, ["DELETE issues/3815/labels/land"]);
  assert.match(jobsFail.lines[1] ?? "", /action: gh run view 602 --repo o\/r/u);

  // 8. shadow batch is never cancelled on withdraw
  const shadowWal = activeWal("s10", [member(3815)], {
    tempBranch: "land/shadow-s10",
    validationRunId: 603,
  });
  const shadow = harness({
    wal: shadowWal,
    pulls: [pull(3815, ["land"])],
    runs: { 603: { id: 603, status: "in_progress", conclusion: null } },
  });
  assert.equal(await shadow.run("withdraw", "3815"), 0);
  assert.deepEqual(shadow.writes, ["DELETE issues/3815/labels/land"]);

  // 9. cancelRun 403 degrades cleanly with warning naming manual action and does not fail withdraw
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

  // 10. workflowRunRest 404 treats run as gone and still wakes waiting PRs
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
