import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  queueTimeoutAdvisory,
  selectProcessTests,
  selectQueueProcessShards,
} from "./select-process-tests.ts";

void test("queue scales from four to twelve shards at 1350 seconds per shard", () => {
  for (const [weight, count] of [
    [1, 4],
    [5400, 4],
    [5401, 5],
    [9450, 7],
    [9451, 8],
    [11503, 9],
    [30000, 12],
  ] as const) {
    assert.equal(selectQueueProcessShards(weight), count);
  }
});

void test("queue never exceeds the pool budget", () => {
  assert.equal(selectQueueProcessShards(11503, 12), 9);
  assert.equal(selectQueueProcessShards(11503, 7), 7);
  assert.equal(selectQueueProcessShards(11503, 2), 4);
  assert.equal(selectQueueProcessShards(30000, 0), 4);
  assert.equal(selectQueueProcessShards(20000, 6), 6);
  assert.equal(selectQueueProcessShards(30000, 99), 12);
  assert.equal(selectQueueProcessShards(100, 0), 4);
});

void test("queue warns when the suite needs more shards than the pool allows", () => {
  assert.equal(queueTimeoutAdvisory(11714, 2), undefined);
  assert.equal(queueTimeoutAdvisory(20000, 4), undefined);
  assert.match(queueTimeoutAdvisory(30000, 3) ?? "", /needs 5 shards.*budget allows 4/u);
  assert.match(queueTimeoutAdvisory(40000, 6) ?? "", /needs 7 shards.*budget allows 6/u);
  assert.equal(queueTimeoutAdvisory(100, 0), undefined);
});

void test("queue without usable weights still respects the pool budget", () => {
  const allFiles = ["src/a.process.test.ts"];
  const run = (maxShards: number) =>
    selectProcessTests({
      event: "merge_group",
      allFiles,
      weights: new Map(),
      queue: { maxShards, weightsUnknown: true },
    }).shardCount;
  assert.equal(run(12), 12);
  assert.equal(run(6), 6);
});

void test("queue always selects the full inventory even with a PR diff", () => {
  const allFiles = Array.from({ length: 20 }, (_, i) => `src/${i}.process.test.ts`);
  const result = selectProcessTests({
    event: "pull_request",
    changedPaths: [],
    allFiles,
    weights: new Map(allFiles.map((file) => [file, 575])),
    queue: { maxShards: 5 },
  });
  assert.equal(result.full, true);
  assert.deepEqual(result.files, allFiles.sort());
  assert.equal(result.shardCount, 5);
  assert.equal(result.shards.at(-1), "5/5");
});

void test("runner pool has a closed v1 configuration and does not force full PR selection", () => {
  const path = ".github/runner-pool.json";
  const { repos, ...settings } = JSON.parse(
    readFileSync(new URL("../../" + path, import.meta.url), "utf8"),
  ) as {
    repos: { repo: string; weight: number }[];
  };
  assert.deepEqual(settings, {
    schema: "runner-pool-v1",
    poolCapacity: 60,
    burstReserve: 10,
    maxRunsPerRepo: 100,
    requestTimeoutMs: 4000,
    totalTimeoutMs: 25000,
    maxConcurrency: 8,
  });
  assert.equal(repos.length, 2);
  for (const entry of repos) {
    assert.deepEqual(Object.keys(entry).sort(), ["repo", "weight"]);
    assert.match(
      entry.repo,
      /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/u,
    );
    assert.equal(entry.weight, 0.5);
  }
  assert.equal(new Set(repos.map(({ repo }) => repo.toLowerCase())).size, repos.length);
  assert.ok(Math.abs(repos.reduce((sum, entry) => sum + entry.weight, 0) - 1) <= 1e-6);
  const result = selectProcessTests({
    event: "pull_request",
    changedPaths: [path],
    allFiles: ["src/a.process.test.ts"],
  });
  assert.equal(result.full, false);
  assert.deepEqual(result.files, []);
});
