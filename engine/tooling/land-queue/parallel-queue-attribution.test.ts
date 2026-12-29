import assert from "node:assert/strict";
import { test } from "node:test";

import { failedJobs, observeJobs, type Job, type Results } from "./actions.ts";
import { classifyFailure } from "./classify.ts";

const GREEN = {
  validate: "success",
  "typescript-unit": "success",
  typescript: "success",
  "native-engine": "success",
} as const;

const makeJob = (name: string, overrides: Partial<Job> = {}): Job => ({
  name,
  html_url: "https://github.test/job",
  conclusion: "failure",
  steps: [{ name: "Run unit tests", conclusion: "failure" }],
  notes: ["Process completed with exit code 1."],
  annotationsUnavailable: false,
  ...overrides,
});

const decide = (results: Results, jobs: Job[]) => {
  const decision = classifyFailure({
    steps: observeJobs(results, jobs),
    batchSize: 2,
    infraRetries: 0,
    nowMs: 0,
  });
  return "failureClass" in decision
    ? `${decision.action}:${decision.failureClass}`
    : decision.action;
};

void test("bisects and blames a unit-and-gates defect while queue shards run in parallel", () => {
  const unitFail = makeJob("typescript / ts-unit-and-gates", {
    html_url: "https://github.test/unit-job",
  });
  const aggregate = makeJob("typescript / typescript", {
    steps: [{ name: "Run pnpm test", conclusion: "failure" }],
  });
  assert.equal(observeJobs({ typescript: "failure" }, [unitFail, aggregate]).length, 1);
  assert.equal(
    decide({ ...GREEN, typescript: "failure" }, [unitFail, aggregate]),
    "bisect:functional-defect",
  );
  assert.deepEqual(
    failedJobs([unitFail, aggregate]).map((entry) => entry.name),
    ["typescript / ts-unit-and-gates"],
  );

  const shardFail = makeJob("typescript / ts-process-queue (1/6)");
  const shardCancelled = makeJob("typescript / ts-process-queue (2/6)", {
    conclusion: "cancelled",
    steps: [],
  });
  const both = [unitFail, shardFail, shardCancelled, aggregate];
  assert.equal(observeJobs({ typescript: "failure" }, both).length, 2);
  assert.equal(decide({ ...GREEN, typescript: "failure" }, both), "bisect:functional-defect");
  assert.deepEqual(
    failedJobs(both).map((entry) => entry.name),
    ["typescript / ts-unit-and-gates", "typescript / ts-process-queue (1/6)"],
  );
});

void test("attributes split typescript-unit failures and ignores ts-queue-verify aggregate", () => {
  const splitUnit = makeJob("typescript-unit / ts-unit-and-gates", {
    steps: [{ name: "Run fast gates", conclusion: "failure" }],
  });
  assert.equal(observeJobs({ "typescript-unit": "failure" }, [splitUnit]).length, 1);
  assert.equal(
    decide({ ...GREEN, "typescript-unit": "failure" }, [splitUnit]),
    "bisect:functional-defect",
  );
  assert.deepEqual(
    failedJobs([splitUnit], ["typescript-unit"]).map((e) => e.name),
    ["typescript-unit / ts-unit-and-gates"],
  );

  const shard = makeJob("typescript / ts-process-queue (3/8)");
  const heavyAggregate = makeJob("typescript / ts-queue-verify", {
    steps: [{ name: "Verify queue suite results", conclusion: "failure" }],
  });
  assert.equal(observeJobs({ typescript: "failure" }, [shard, heavyAggregate]).length, 1);
  assert.deepEqual(
    failedJobs([shard, heavyAggregate], ["typescript"]).map((e) => e.name),
    ["typescript / ts-process-queue (3/8)"],
  );
});
