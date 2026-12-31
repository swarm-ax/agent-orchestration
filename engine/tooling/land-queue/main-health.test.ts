import assert from "node:assert/strict";
import { test } from "node:test";

import { createGitHub } from "./github.ts";
import { mainHealth } from "./main-health.ts";
import type { WorkflowJobSnapshot, WorkflowRunSnapshot } from "./rest-reads.ts";

const run = (id: number, conclusion: string): WorkflowRunSnapshot => ({
  id,
  displayTitle: "t",
  status: "completed",
  conclusion,
  event: "push",
  createdAt: "2026-12-31T00:00:00Z",
  runStartedAt: null,
  updatedAt: "2026-12-31T00:00:00Z",
});
const job = (name: string, conclusion: string | null, id = 1): WorkflowJobSnapshot => ({
  id,
  name,
  status: "completed",
  conclusion,
  startedAt: null,
  completedAt: null,
});
const forge = (runs: WorkflowRunSnapshot[], jobs: Record<number, WorkflowJobSnapshot[]> = {}) => {
  const reads = {
    latestPushRunsRest: (_file: string, page = 1) =>
      Promise.resolve(runs.slice(30 * (page - 1), 30 * page)),
    runJobsRest: (id: number) => Promise.resolve(jobs[id] ?? []),
  };
  return { within: () => reads };
};
const BUILD = [job("verify", "success"), job("build / build (linux-x64)", "failure")];
const ASSEMBLY = "build / engine-assemble";
const VERIFY = [job("verify", "failure")];
const HERE = "https://github.com/o/r/actions/runs/9";
const RED = { red: "https://github.com/o/r/actions/runs/2" };

void test("a failed build job holds the queue", async () => {
  assert.deepEqual(await mainHealth(forge([run(2, "failure")], { 2: BUILD }), HERE), RED);
});

void test("a newer success releases the queue", async () => {
  const runs = [run(3, "success"), run(2, "failure")];
  assert.deepEqual(await mainHealth(forge(runs, { 2: BUILD }), HERE), {});
});

void test("cancelled runs and failures outside the build do not release or hold", async () => {
  const runs = [run(4, "cancelled"), run(3, "failure"), run(2, "failure")];
  assert.deepEqual(await mainHealth(forge(runs, { 3: VERIFY, 2: BUILD }), HERE), RED);
  assert.deepEqual(await mainHealth(forge([run(3, "failure")], { 3: VERIFY }), HERE), {});
});

void test("a failed read does not hold the queue", async () => {
  const failing = {
    ...forge([]).within(),
    latestPushRunsRest: () => Promise.reject(new Error("502")),
  };
  const github = { within: () => failing };
  const health = await mainHealth(github, HERE);
  assert.equal(health.red, undefined);
  assert.match(health.note ?? "", /could not read.*502/u);
});

void test("inconclusive pushes do not hide an older build failure", async () => {
  const runs = [8, 7, 6, 5, 4, 3].map((id) => run(id, "failure"));
  const jobs = Object.fromEntries(runs.map(({ id }) => [id, VERIFY]));
  assert.deepEqual(
    await mainHealth(forge([...runs, run(2, "failure")], { ...jobs, 2: BUILD }), HERE),
    RED,
  );
});

void test("a rerun of the failed build holds until it ends well", async () => {
  const retried = (conclusion: string | null) => [
    ...BUILD,
    job("build / build (linux-x64)", conclusion, 2),
    job(ASSEMBLY, conclusion, 3),
  ];
  const pending = { ...run(2, "success"), status: "in_progress", conclusion: null };
  for (const conclusion of [null, "cancelled"]) {
    const runs = [pending, run(1, "success")];
    assert.deepEqual(await mainHealth(forge(runs, { 2: retried(conclusion) }), HERE), RED);
  }
  const done = [run(2, "failure"), run(1, "success")];
  assert.deepEqual(await mainHealth(forge(done, { 2: retried("success") }), HERE), {});
});

void test("no amount of inconclusive pushes forgets a failure or invents one", async () => {
  const many = (conclusion: string) =>
    Array.from({ length: 90 }, (_, index) => run(100 - index, conclusion));
  const cancelled = await mainHealth(
    forge([...many("cancelled"), run(2, "failure")], { 2: BUILD }),
    HERE,
  );
  assert.deepEqual(cancelled, RED);
  const jobs = Object.fromEntries(many("failure").map(({ id }) => [id, VERIFY]));
  assert.deepEqual(
    await mainHealth(forge([...many("failure"), run(2, "success")], jobs), HERE),
    {},
  );
  assert.deepEqual(await mainHealth(forge(many("failure"), jobs), HERE), {});
});

void test("a rerun stays red until every leg and the assembly end well", async () => {
  const leg = (os: string, conclusion: string | null, id: number) =>
    job(`build / build (${os})`, conclusion, id);
  const first = [leg("linux-x64", "failure", 1), leg("darwin-arm64", "cancelled", 2)];
  const halfway = [...first, job(ASSEMBLY, "skipped", 3), leg("linux-x64", "success", 4)];
  const passed = [...halfway, leg("darwin-arm64", "success", 5)];
  const older = run(1, "success");
  for (const jobs of [halfway, passed, [...passed, job(ASSEMBLY, "cancelled", 6)]]) {
    const github = forge([run(2, "cancelled"), older], { 2: jobs });
    assert.deepEqual(await mainHealth(github, HERE), RED);
  }
  const assembled = [...passed, job(ASSEMBLY, "success", 6)];
  assert.deepEqual(await mainHealth(forge([run(2, "failure"), older], { 2: assembled }), HERE), {});
});

void test("legs that pass before the assembly exists decide nothing", async () => {
  const running = { ...run(3, "success"), status: "in_progress", conclusion: null };
  const jobs = { 3: [job("build / build (linux-x64)", "success")], 2: BUILD };
  assert.deepEqual(await mainHealth(forge([running, run(2, "failure")], jobs), HERE), RED);
});

void test("an assembly that timed out holds the queue", async () => {
  const jobs = [job("build / engine-assemble", "timed_out")];
  const github = forge([run(2, "failure"), run(1, "success")], { 2: jobs });
  assert.deepEqual(await mainHealth(github, HERE), RED);
});

void test("retries that outlast the read budget do not hold the queue", async () => {
  let clock = Date.now();
  const github = createGitHub({
    repo: "o/r",
    token: "t",
    now: () => clock,
    sleep: (ms) => Promise.resolve(void (clock += ms)),
    transport: () => {
      clock += 1000;
      return Promise.resolve(new Response("{}", { status: 503, headers: { "retry-after": "70" } }));
    },
  });
  const health = await mainHealth(github, HERE, () => clock);
  assert.equal(health.red, undefined);
  assert.match(health.note ?? "", /could not read the publication of main/u);
});
