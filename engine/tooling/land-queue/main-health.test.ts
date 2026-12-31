import assert from "node:assert/strict";
import { test } from "node:test";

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
const job = (name: string, conclusion: string): WorkflowJobSnapshot => ({
  id: 1,
  name,
  status: "completed",
  conclusion,
  startedAt: null,
  completedAt: null,
});
const forge = (runs: WorkflowRunSnapshot[], jobs: Record<number, WorkflowJobSnapshot[]> = {}) => ({
  latestPushRunsRest: () => Promise.resolve(runs),
  runJobsRest: (id: number) => Promise.resolve(jobs[id] ?? []),
});
const BUILD = [job("verify", "success"), job("build / build (linux-x64)", "failure")];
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
  const github = { ...forge([]), latestPushRunsRest: () => Promise.reject(new Error("502")) };
  const health = await mainHealth(github, HERE);
  assert.equal(health.red, undefined);
  assert.match(health.note ?? "", /could not read.*502/u);
});
