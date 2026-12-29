import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { selectProcessTests, selectQueueProcessShards } from "./select-process-tests.ts";

void test("queue scales from two to twelve shards at 1350 seconds per shard", () => {
  for (const [weight, count] of [
    [1, 2],
    [2700, 2],
    [2701, 3],
    [9450, 7],
    [9451, 8],
    [11503, 9],
    [30000, 12],
  ] as const) {
    assert.equal(selectQueueProcessShards(weight), count);
  }
});

void test("queue yields spare slots without dropping below the timeout floor", () => {
  assert.equal(selectQueueProcessShards(11503, 12), 9);
  assert.equal(selectQueueProcessShards(11503, 7), 7);
  assert.equal(selectQueueProcessShards(11503, 2), 6);
  assert.equal(selectQueueProcessShards(30000, 0), 12);
  assert.equal(selectQueueProcessShards(100, 0), 2);
});

void test("queue always selects the full inventory even with a PR diff", () => {
  const allFiles = Array.from({ length: 20 }, (_, i) => `src/${i}.process.test.ts`);
  const result = selectProcessTests({
    event: "pull_request",
    changedPaths: [],
    allFiles,
    weights: new Map(allFiles.map((file) => [file, 575])),
    queue: { maxShards: 3 },
  });
  assert.equal(result.full, true);
  assert.deepEqual(result.files, allFiles.sort());
  assert.equal(result.shardCount, 6);
  assert.equal(result.shards.at(-1), "6/6");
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
    maxRunsPerRepo: 15,
    requestTimeoutMs: 4000,
    totalTimeoutMs: 8000,
    maxConcurrency: 4,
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
