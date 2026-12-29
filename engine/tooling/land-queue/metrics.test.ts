import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { runCli, type CliDeps } from "./cli.ts";
import { createGitHub } from "./github.ts";
import { computeQueueMetrics, formatQueueMetrics } from "./metrics.ts";
import type { MergedPullSnapshot, WorkflowJobSnapshot, WorkflowRunSnapshot } from "./rest-reads.ts";

const NOW = Date.parse("2026-01-02T00:00:00Z");
const at = (minute: number) => new Date(NOW - 24 * 3_600_000 + minute * 60_000).toISOString();

type Run = WorkflowRunSnapshot & { jobs: WorkflowJobSnapshot[] };
type Spec = [name: string, conclusion: string, start: number, end: number];

let ids = 0;
const job = ([name, conclusion, start, end]: Spec): WorkflowJobSnapshot => ({
  id: ++ids,
  name,
  status: "completed",
  conclusion,
  startedAt: at(start),
  completedAt: at(end),
});
function run(
  conclusion: string,
  jobs: Spec[],
  { title = "ao-land-queue n1-1", start = 0, end = 30, status = "completed" } = {},
): Run {
  return {
    id: ++ids,
    displayTitle: title,
    status,
    conclusion,
    event: "workflow_dispatch",
    createdAt: at(start),
    runStartedAt: at(start),
    updatedAt: at(end),
    jobs: jobs.map(job),
  };
}
const batch = (conclusion: string, start: number, end: number, title?: string) =>
  run(
    conclusion,
    [
      ["plan", "success", start, start + 1],
      ["validate / validate", conclusion, start + 1, end],
    ],
    { start, end, ...(title === undefined ? {} : { title }) },
  );
const compute = (runs: Run[], mergedPulls: MergedPullSnapshot[] = [], hours = 24) =>
  computeQueueMetrics({
    nowMs: NOW,
    hours,
    runs,
    jobsByRunId: new Map(runs.map((r) => [r.id, r.jobs])),
    mergedPulls,
  });
const merged = (number: number, minute: number): MergedPullSnapshot => ({
  number,
  mergedAt: at(minute),
  createdAt: at(0),
});

void test("idle wakes and superseded runs are not batches", () => {
  const idle = run("success", [
    ["plan", "success", 0, 1],
    ["validate", "skipped", 1, 1],
    ["certify-and-land", "skipped", 1, 1],
    ["finalize", "skipped", 1, 1],
  ]);
  const superseded = run("cancelled", [], { end: 10 });
  const unstarted = run("cancelled", [["plan", "cancelled", 0, 1]]);
  unstarted.jobs = unstarted.jobs.map((j) => ({ ...j, startedAt: null }));
  const m = compute([idle, superseded, unstarted]);
  assert.equal(m.runsScanned, 3);
  assert.equal(m.idleRuns, 3);
  assert.equal(m.batches.total, 0);
  assert.equal(m.activeQueueHours, 0);
});

void test("backoff timers are excluded regardless of verdict or job visibility", () => {
  for (const conclusion of ["success", "failure", "cancelled"]) {
    const title = "ao-land-queue-backoff w42-2";
    const m = compute([
      run(conclusion, [["wake-after-backoff", conclusion, 5, 6]]),
      run(conclusion, [["wake-after-backoff", conclusion, 5, 6]], { title }),
      run(conclusion, [], { title }),
    ]);
    assert.deepEqual([m.runsScanned, m.batches.total, m.cancelledOther], [0, 0, 0], conclusion);
  }
});

void test("a batch that lists the wake job as skipped is still measured", () => {
  const listed = run("success", [
    ["wake-after-backoff", "skipped", 0, 0],
    ["validate", "success", 1, 9],
  ]);
  assert.equal(compute([listed]).batches.total, 1);
});

void test("a failed plan is a red batch even when every other job was skipped", () => {
  for (const conclusion of ["failure", "cancelled"]) {
    const failed = run(conclusion, [
      ["plan", "timed_out", 2, 12],
      ["validate", "skipped", 12, 12],
      ["certify-and-land", "skipped", 12, 12],
    ]);
    const m = compute([failed]);
    assert.deepEqual([m.idleRuns, m.batches.red, m.meanRedMin], [0, 1, 10]);
    assert.deepEqual(m.failedByJob, { plan: 1 });
  }
});

void test("a failed run without jobs is a red batch of the workflow", () => {
  for (const conclusion of ["failure", "startup_failure"]) {
    const m = compute([run(conclusion, [], { end: 3 })]);
    assert.deepEqual([m.idleRuns, m.batches.red, m.meanRedMin], [0, 1, 3]);
    assert.deepEqual(m.failedByJob, { workflow: 1 });
  }
});

void test("only completed runs that started inside the window are scanned", () => {
  const running = run("success", [["validate", "success", 0, 5]], { status: "in_progress" });
  const old = batch("success", -10, 5);
  const future = batch("success", 24 * 60 + 1, 24 * 60 + 5);
  assert.equal(compute([running, old, future]).runsScanned, 0);
});

void test("first-try green rate counts normal batches and not bisect probes", () => {
  const m = compute([
    batch("success", 0, 10),
    batch("success", 20, 40),
    batch("failure", 50, 60),
    batch("success", 70, 80, "ao-land-queue n2-1-L"),
    batch("failure", 70, 90, "ao-land-queue n2-1-R"),
  ]);
  assert.deepEqual(m.batches, {
    total: 5,
    green: 3,
    red: 2,
    normalTotal: 3,
    normalGreen: 2,
    normalRed: 1,
    bisectTotal: 2,
    bisectGreen: 1,
    bisectRed: 1,
  });
  assert.equal(m.firstTryGreenRate, 2 / 3);
  assert.deepEqual([m.meanGreenMin, m.p50GreenMin], [13.33, 10]);
  assert.deepEqual([m.meanRedMin, m.p50RedMin], [15, 15]);
  assert.equal(m.activeBatchWallMin, 70);
  assert.equal(m.redBatchMin, 30);
  assert.equal(m.bisectTotalMin, 30);
  assert.equal(m.wastedQueueMin, 30);
  assert.equal(m.wastedQueueTimePct, 30 / 70);
});

void test("a red batch cancelled early is red; an external cancellation is not", () => {
  const early = run("cancelled", [
    ["plan", "success", 0, 1],
    ["typescript / ts-process-queue (5/8)", "failure", 1, 9],
    ["native-engine / native-linux-host", "cancelled", 1, 10],
  ]);
  const external = run("cancelled", [
    ["plan", "success", 0, 1],
    ["validate / validate", "cancelled", 1, 5],
  ]);
  const odd = run("success", [["validate / validate", "cancelled", 1, 5]]);
  const m = compute([early, external, odd]);
  assert.equal(m.batches.red, 1);
  assert.equal(m.batches.total, 1);
  assert.equal(m.cancelledOther, 2);
});

void test("concurrent probes count once in active queue hours", () => {
  const m = compute(
    [batch("success", 0, 60, "n-L"), batch("failure", 30, 90, "n-R"), batch("success", 120, 150)],
    [merged(1, 60), merged(2, 90), merged(3, -1)],
  );
  assert.equal(m.activeQueueHours, 2);
  assert.equal(m.activeBatchWallMin, 150);
  assert.equal(m.prsLanded, 2);
  assert.equal(m.prsPerActiveHour, 1);
  assert.equal(m.prsPerWallHour, 2 / 24);
});

void test("duration spans executed jobs and falls back to run times", () => {
  const queued = run(
    "success",
    [
      ["plan", "success", 20, 21],
      ["validate", "success", 21, 30],
      ["finalize", "skipped", 90, 0],
    ],
    { start: 0, end: 40 },
  );
  assert.equal(compute([queued]).meanGreenMin, 10);
  queued.jobs = queued.jobs.map((j) => ({ ...j, completedAt: null }));
  assert.equal(compute([queued]).meanGreenMin, 40);
});

const red = (name: string, end: number) =>
  run(
    "failure",
    [
      ["plan", "success", 0, 1],
      [name, "failure", 1, 10],
      ["typescript / typescript", "failure", 11, 12],
      ["certify-and-land", "success", 12, end],
    ],
    { end },
  );

void test("shards merge into one bucket and the tail follows the first failure", () => {
  const m = compute([
    red("typescript / ts-process-queue (5/8)", 17),
    red("typescript / ts-process-queue (11/12)", 14),
    red("native-engine / Native engine (ubuntu-22.04)", 10),
  ]);
  assert.deepEqual(Object.entries(m.failedByJob), [
    ["typescript / ts-process-queue", 2],
    ["native-engine / Native engine (ubuntu-22.04)", 1],
  ]);
  assert.equal(m.postFailureTailMin, 13);
});

void test("a bookkeeping job is blamed only when nothing else failed", () => {
  const both = run("failure", [
    ["validate", "failure", 2, 8],
    ["certify-and-land", "failure", 1, 3],
  ]);
  const only = run("failure", [
    ["validate", "success", 1, 5],
    ["certify-and-land", "failure", 5, 6],
  ]);
  assert.deepEqual(compute([both, only]).failedByJob, { "certify-and-land": 1, validate: 1 });
});

void test("an empty window has null rates and no NaN", () => {
  const m = compute([]);
  assert.equal(m.firstTryGreenRate, null);
  assert.equal(m.meanGreenMin, null);
  assert.equal(m.p50RedMin, null);
  assert.equal(m.wastedQueueTimePct, null);
  assert.equal(m.prsPerActiveHour, null);
  assert.equal(m.prsPerWallHour, 0);
  assert.equal(m.windowStartIso, at(0));
  assert.doesNotMatch(`${JSON.stringify(m)}\n${formatQueueMetrics(m)}`, /NaN|Infinity/u);
});

void test("the summary shows each metric without ANSI codes", () => {
  const m = compute(
    [batch("success", 0, 10), red("typescript / ts-process-queue (5/8)", 20)],
    [merged(1, 10)],
  );
  assert.equal(
    formatQueueMetrics(m),
    [
      `window: 24h ${at(0)}..${at(24 * 60)} runs=2 idle=0 cancelled_other=0`,
      "batches: normal_green=1/2 first_try_green_rate=50% bisect_green=0/0",
      "duration_min: green mean=10 p50=10 red mean=20 p50=20",
      "wasted: red_batch_min=20 bisect_min=0 wasted_pct=67% post_failure_tail_min=10",
      "throughput: prs_landed=1 active_h=0.33 prs/active_h=3 prs/wall_h=0.04",
      "failed_by_job:",
      "  typescript / ts-process-queue: 1 (100%)",
    ].join("\n"),
  );
});

void test("job names cannot add terminal escapes or lines to the summary", () => {
  const name = "validate\u001B[31mINJECT\u001B[0m\u009B2J\u001B]0;t\u0007\nspoofed: 99";
  const text = formatQueueMetrics(compute([red(name, 14)]));
  assert.doesNotMatch(text.replaceAll("\n", ""), /\p{Cc}/u);
  assert.equal(text.split("\n").at(-1), "  validateINJECT spoofed: 99: 1 (100%)");
});

type Json = Record<string, unknown>;
function forge(answer: (path: string, page: number) => unknown) {
  const reads: string[] = [];
  const github = createGitHub({
    repo: "o/r",
    token: "test-token",
    retryBudgetMs: 0,
    transport: (url, init) => {
      assert.equal(init.method, "GET");
      const { pathname, search, searchParams } = new URL(url);
      const path = decodeURIComponent(pathname.replace("/repos/o/r/", "") + search);
      reads.push(path);
      const data = answer(path, Number(searchParams.get("page")));
      return Promise.resolve(data instanceof Response ? data : Response.json(data));
    },
  });
  return { github, reads };
}
const rawRun = (id: number, over: Json = {}): Json => ({
  id,
  display_title: "ao-land-queue n1-1",
  status: "completed",
  conclusion: "success",
  event: "workflow_dispatch",
  created_at: at(0),
  run_started_at: at(0),
  updated_at: at(10),
  ...over,
});
const rawJob = (id: number, over: Json = {}): Json => ({
  id,
  name: "validate",
  status: "completed",
  conclusion: "success",
  started_at: at(0),
  completed_at: at(10),
  ...over,
});
const many = (count: number, row: (id: number) => Json) =>
  Array.from({ length: count }, (_, index) => row(index + 1));

void test("workflow runs and jobs are read across pages and listed once", async () => {
  const runs = forge((_, page) => ({
    total_count: 101,
    workflow_runs: page === 1 ? many(100, rawRun) : [rawRun(100), rawRun(101)],
  }));
  const { runs: found, truncated } = await runs.github.workflowRunsRest(
    "land-queue.yml",
    at(0),
    at(60),
  );
  assert.deepEqual([found.length, truncated], [101, false]);
  assert.deepEqual(runs.reads, [
    `actions/workflows/land-queue.yml/runs?created=>=${at(-15)}&per_page=100&page=1`,
    `actions/workflows/land-queue.yml/runs?created=>=${at(-15)}&per_page=100&page=2`,
  ]);
  assert.deepEqual(found[0], {
    id: 1,
    displayTitle: "ao-land-queue n1-1",
    status: "completed",
    conclusion: "success",
    event: "workflow_dispatch",
    createdAt: at(0),
    runStartedAt: at(0),
    updatedAt: at(10),
  });
  const jobs = forge(() => ({ total_count: 1, jobs: [rawJob(1, { started_at: null })] }));
  assert.deepEqual(await jobs.github.runJobsRest(7), [
    {
      id: 1,
      name: "validate",
      status: "completed",
      conclusion: "success",
      startedAt: null,
      completedAt: at(10),
    },
  ]);
  assert.deepEqual(jobs.reads, ["actions/runs/7/jobs?per_page=100&page=1"]);
  const endless = forge(() => ({ total_count: 1e6, jobs: many(100, rawJob) }));
  await assert.rejects(endless.github.runJobsRest(7), /exceeded 50 pages/u);
});

void test("malformed runs, jobs and counts are rejected", async () => {
  const counts = [undefined, "1", -1, 1.5];
  const badRuns: unknown[] = [
    [],
    ...counts.map((total_count) => ({ total_count, workflow_runs: [] })),
    { total_count: 1, workflow_runs: null },
    ...[
      { id: 0 },
      { display_title: 1 },
      { status: null },
      { conclusion: undefined },
      { event: "" },
      { created_at: "today" },
      { run_started_at: 5 },
      { updated_at: null },
    ].map((over) => ({ total_count: 1, workflow_runs: [rawRun(1, over)] })),
  ];
  for (const answer of badRuns) {
    const f = forge(() => answer);
    await assert.rejects(f.github.workflowRunsRest("w.yml", at(0), at(60)), /malformed/u);
  }
  const badJobs: unknown[] = [
    ...counts.map((total_count) => ({ total_count, jobs: [] })),
    ...[{ id: "1" }, { name: "" }, { started_at: "x" }, { completed_at: undefined }].map(
      (over) => ({
        total_count: 1,
        jobs: [rawJob(1, over)],
      }),
    ),
  ];
  for (const answer of badJobs)
    await assert.rejects(forge(() => answer).github.runJobsRest(1), /malformed/u);
});

void test("a long window is read in ranges of at most 48 hours", async () => {
  const urls: string[] = [];
  let chunk = 0;
  const github = createGitHub({
    repo: "o/r",
    token: "test-token",
    transport: (url) => {
      urls.push(url);
      chunk += 1;
      const rows = [rawRun(chunk), rawRun(chunk + 1)];
      return Promise.resolve(Response.json({ total_count: 2, workflow_runs: rows }));
    },
  });
  const found = await github.workflowRunsRest("w.yml", at(0), at(168 * 60));
  assert.deepEqual([found.runs.map((r) => r.id), found.truncated], [[1, 2, 3, 4, 5], false]);
  const encoded = /\?created=20[\d-]+T\d\d%3A\d\d%3A[\d.]+Z\.\.20/u;
  assert.ok(
    urls.every((url) => encoded.test(url)),
    urls.join(" "),
  );
  const ranges = urls.map((url) => new URL(url).searchParams.get("created")?.split(".."));
  const hour = 60;
  assert.deepEqual(ranges, [
    [at(-15), at(48 * hour - 15)],
    [at(48 * hour - 15), at(96 * hour - 15)],
    [at(96 * hour - 15), at(144 * hour - 15)],
    [at(144 * hour - 15), at(168 * hour)],
  ]);
});

void test("runs cut off at the API result cap are reported as truncated", async () => {
  const f = forge((_, page) =>
    page <= 10
      ? { total_count: 2500, workflow_runs: many(100, (n) => rawRun(page * 1000 + n)) }
      : { total_count: 0, workflow_runs: [] },
  );
  const found = await f.github.workflowRunsRest("w.yml", at(0), at(60));
  assert.deepEqual([found.runs.length, found.truncated, f.reads.length], [1000, true, 11]);
  const endless = forge(() => ({ total_count: 1e6, workflow_runs: many(100, rawRun) }));
  assert.equal((await endless.github.workflowRunsRest("w.yml", at(0), at(60))).truncated, true);
  const warning = "warning: workflow runs were truncated by API limits; rates may be skewed";
  const input = { nowMs: NOW, hours: 24, runs: [], jobsByRunId: new Map(), mergedPulls: [] };
  const cut = computeQueueMetrics({ ...input, truncated: found.truncated });
  assert.equal(formatQueueMetrics(cut).split("\n")[1], warning);
  assert.equal(cut.truncated, true);
  assert.equal(compute([]).truncated, false);
  assert.ok(!formatQueueMetrics(compute([])).includes(warning));
});

const rawPull = (number: number, merged_at: string | null, updated_at = merged_at ?? at(30)) => ({
  number,
  merged_at,
  updated_at,
  created_at: at(-60),
});

void test("merged pulls stop at the first page that reaches back past the window", async () => {
  const page1 = many(100, (n) => rawPull(n, at(100)));
  const page2 = [
    rawPull(100, at(100)),
    rawPull(101, null),
    rawPull(102, at(-1), at(50)),
    rawPull(103, at(0)),
    ...many(96, (n) => rawPull(n + 200, at(-20))),
  ];
  const f = forge((_, page) => (page === 1 ? page1 : page2));
  const found = await f.github.mergedPullsSinceRest(at(0), "main");
  assert.deepEqual(found.map((p) => p.number).slice(99), [100, 103]);
  assert.deepEqual(found[0], { number: 1, mergedAt: at(100), createdAt: at(-60) });
  assert.deepEqual(
    f.reads,
    [1, 2].map(
      (page) =>
        `pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=${page}`,
    ),
  );
  const short = forge(() => [rawPull(1, at(5))]);
  assert.equal((await short.github.mergedPullsSinceRest(at(0), "main")).length, 1);
  assert.equal(short.reads.length, 1);
  for (const bad of [{ number: "1" }, { merged_at: undefined }, { updated_at: "x" }]) {
    const broken = forge(() => [{ ...rawPull(1, at(5)), ...bad }]);
    await assert.rejects(broken.github.mergedPullsSinceRest(at(0), "main"), /malformed/u);
  }
});

function cli() {
  const lines: string[] = [];
  const f = forge((path) => {
    if (path.startsWith("pulls?")) return [rawPull(1, at(5))];
    if (path.startsWith("actions/runs/")) return { total_count: 1, jobs: [rawJob(1, { id: 9 })] };
    const rows = [
      rawRun(1),
      rawRun(2, { conclusion: "skipped" }),
      rawRun(3, { status: "in_progress", conclusion: null }),
      rawRun(4, { created_at: at(-600), run_started_at: at(-600) }),
      ...many(20, (n) => rawRun(n + 10, { conclusion: "cancelled" })),
    ];
    return { total_count: rows.length, workflow_runs: rows };
  });
  const deps: CliDeps = {
    env: {},
    github: f.github,
    repo: "o/r",
    out: (line) => void lines.push(line),
    sleep: () => Promise.resolve(),
    now: () => NOW,
  };
  return { ...f, lines, run: (...args: string[]) => runCli(["metrics", ...args], deps) };
}

void test("metrics reads jobs only for completed, unskipped runs in the window", async () => {
  const f = cli();
  assert.equal(await f.run("--json"), 0);
  assert.equal(f.lines.length, 1);
  assert.doesNotMatch(f.lines[0] ?? "", /\n/u);
  const json = JSON.parse(f.lines[0] ?? "") as { windowHours: number; runsScanned: number };
  assert.deepEqual([json.windowHours, json.runsScanned], [24, 22]);
  const jobs = f.reads.filter((path) => path.startsWith("actions/runs/"));
  assert.deepEqual(
    jobs.map((path) => Number(path.split("/")[2])).toSorted((a, b) => a - b),
    [1, ...many(20, (n) => ({ n: n + 10 })).map(({ n }) => n as number)],
  );
  assert.ok(f.reads.some((path) => path.includes(`created=>=${at(-15)}`)));
});

void test("a failed job read stops the other readers", async () => {
  let jobReads = 0;
  const f = forge((path) => {
    if (path.startsWith("pulls?")) return [];
    if (path.startsWith("actions/runs/")) {
      jobReads += 1;
      if (jobReads === 1) return new Response("bad credentials", { status: 401 });
      return { total_count: 0, jobs: [] };
    }
    return { total_count: 20, workflow_runs: many(20, rawRun) };
  });
  const deps: CliDeps = {
    env: {},
    github: f.github,
    repo: "o/r",
    out: () => assert.fail("unexpected output"),
    sleep: () => Promise.resolve(),
    now: () => NOW,
  };
  await assert.rejects(runCli(["metrics"], deps), /401/u);
  await setImmediate();
  assert.ok(jobReads <= 6, `${jobReads} job reads`);
});

void test("metrics accepts a window of up to seven days and nothing else", async () => {
  for (const hours of ["24", "6", "0.5", "168"]) {
    const f = cli();
    assert.equal(await f.run("--hours", hours), 0);
    assert.match(f.lines[0] ?? "", new RegExp(`^window: ${hours.replace(".", "\\.")}h `, "u"));
  }
  for (const args of [
    ["--hours", "0"],
    ["--hours=-1"],
    ["--hours", "-1"],
    ["--hours", "abc"],
    ["--hours", ""],
    ["--hours", "200"],
    ["--hours", "Infinity"],
    ["--urgent"],
    ["5"],
  ]) {
    const f = cli();
    await assert.rejects(f.run(...args), /--hours|--urgent|Unexpected argument/u, args.join(" "));
    assert.deepEqual([f.reads, f.lines], [[], []]);
  }
});

void test("other commands refuse --hours", async () => {
  const f = cli();
  const deps: CliDeps = {
    env: {},
    github: f.github,
    repo: "o/r",
    out: () => assert.fail("unexpected output"),
    sleep: () => Promise.resolve(),
    now: () => NOW,
  };
  for (const argv of [["status"], ["withdraw", "5"], ["enqueue", "5", "--head", "a".repeat(40)]])
    await assert.rejects(runCli([...argv, "--hours", "1"], deps), /Unknown option .--hours/u);
  assert.deepEqual(f.reads, []);
});
