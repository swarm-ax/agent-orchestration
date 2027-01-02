import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  loadRunnerPoolConfig,
  type PoolSnapshot,
  type RunnerPoolConfig,
} from "@swarm-ax/swarmready-tools/runner-pool";

import {
  decideQueueShards,
  FIXED_LANE_JOBS,
  MAX_QUEUE_SHARDS,
  MIN_QUEUE_SHARDS,
  MAX_TWO_LANE_SHARDS,
  POST_SELECTION_FIXED_JOBS,
  PRE_SELECTION_FIXED_JOBS,
  readQueueShardBudget,
} from "./runner-pool-budget.ts";
import { selectQueueProcessShards } from "./select-process-tests.ts";

const CONFIG_PATH = resolve(import.meta.dirname, "../../.github/runner-pool.json");
const config: RunnerPoolConfig = loadRunnerPoolConfig(CONFIG_PATH);
const [self, peer] = config.repos.map(({ repo }) => repo) as [string, string];
const FAIR_SHARE = 30;
const QUEUE_WEIGHT = 11_714;
const env = { GITHUB_REPOSITORY: self, GH_TOKEN: "token", GITHUB_RUN_ID: "1" };

function snapshot(ownDemand: number, peerDemand: number): PoolSnapshot {
  return {
    selfRepo: self,
    selfReadOk: true,
    peerReadOk: true,
    ownInProgress: ownDemand,
    ownQueued: 0,
    ownDemand,
    peerInProgress: peerDemand,
    peerQueued: 0,
    peerDemand,
    repos: [],
    failedPeers: [],
    selfFailure: null,
    restCalls: 0,
    elapsedMs: 0,
  };
}

const budget = (own: number, other: number) =>
  decideQueueShards(config, snapshot(own, other)).maxShards;

type Jobs = Record<string, readonly string[]>;

function api(jobs: Jobs): (url: string) => Promise<Response> {
  return (url) => {
    const repo = Object.keys(jobs).find((name) => url.includes(`/repos/${name}/`)) ?? "";
    const statuses = jobs[repo] ?? [];
    if (url.includes("/jobs?")) {
      const rows = statuses.map((status, id) => ({ id: id + 1, status }));
      return Promise.resolve(Response.json({ total_count: rows.length, jobs: rows }));
    }
    const rows = url.includes("status=in_progress") && statuses.length > 0 ? [{ id: 1 }] : [];
    return Promise.resolve(Response.json({ total_count: rows.length, workflow_runs: rows }));
  };
}

async function captured(
  t: test.TestContext,
  run: () => Promise<number>,
): Promise<{ shards: number; stderr: string }> {
  const warn = t.mock.method(console, "warn", () => undefined);
  const shards = await run();
  const stderr = warn.mock.calls.map(({ arguments: args }) => args.join(" ")).join("\n");
  warn.mock.restore();
  return { shards, stderr };
}

void test("two busy lanes with a busy peer stay inside the fair share", () => {
  assert.equal(FIXED_LANE_JOBS, PRE_SELECTION_FIXED_JOBS + POST_SELECTION_FIXED_JOBS);

  const bothSelecting = budget(2 * PRE_SELECTION_FIXED_JOBS + 1, 40);
  assert.equal(bothSelecting, MAX_TWO_LANE_SHARDS);
  assert.ok(2 * (bothSelecting + FIXED_LANE_JOBS) <= FAIR_SHARE);

  const first = selectQueueProcessShards(QUEUE_WEIGHT, budget(PRE_SELECTION_FIXED_JOBS, 40));
  assert.equal(first, 9);
  const second = budget(first + FIXED_LANE_JOBS + PRE_SELECTION_FIXED_JOBS, 40);
  assert.equal(second, 4);
  assert.ok(first + second + 2 * FIXED_LANE_JOBS <= FAIR_SHARE);
});

void test("fixed jobs that have not started are reserved once", () => {
  assert.equal(budget(0, 40), budget(PRE_SELECTION_FIXED_JOBS, 40));
  assert.equal(budget(PRE_SELECTION_FIXED_JOBS, 40), 10);
});

void test("a second lane that is still starting keeps this lane at six shards", () => {
  assert.equal(budget(9, 40), MAX_TWO_LANE_SHARDS);
  // Above six, the free slots must cover both lanes in full.
  assert.equal(budget(9, 14), 7);
  assert.equal(budget(9, 5), MAX_QUEUE_SHARDS);
});

void test("the budget never takes the lane past the fair share", () => {
  for (let own = PRE_SELECTION_FIXED_JOBS; own <= FAIR_SHARE - 2; own++) {
    const shards = selectQueueProcessShards(QUEUE_WEIGHT, budget(own, 40));
    assert.ok(
      own + POST_SELECTION_FIXED_JOBS + shards <= FAIR_SHARE || shards === MIN_QUEUE_SHARDS,
      `own=${own} shards=${shards}`,
    );
  }
  // Above the share the extra jobs wait for a runner; fewer shards would exceed the job timeout.
  assert.equal(selectQueueProcessShards(QUEUE_WEIGHT, budget(25, 40)), MIN_QUEUE_SHARDS);
});

void test("two simultaneous selectors stay inside the pool share for any peer demand", () => {
  assert.equal(budget(17 + 1, 40), 4);
  assert.ok(17 + 2 * (budget(17 + 1, 40) + POST_SELECTION_FIXED_JOBS) <= FAIR_SHARE);
  for (const [otherJobs, expected] of [
    [13, 6],
    [14, 6],
    [15, 5],
    [16, 5],
    [17, 4],
    [18, 4],
    [24, 4],
    [26, 4],
  ] as const) {
    assert.equal(budget(otherJobs + 1, 40), expected, `otherJobs=${otherJobs}`);
  }
  const usable = config.poolCapacity - config.burstReserve;
  for (let peerDemand = 0; peerDemand <= 40; peerDemand++) {
    const share = Math.max(FAIR_SHARE, usable - peerDemand);
    for (let otherJobs = 0; otherJobs <= share - 4; otherJobs++) {
      // Each selector excludes its own job and sees the other one.
      const shards = budget(otherJobs + 1, peerDemand);
      assert.ok(
        otherJobs + 2 * (shards + POST_SELECTION_FIXED_JOBS) <= share ||
          shards === MIN_QUEUE_SHARDS,
        `peerDemand=${peerDemand} otherJobs=${otherJobs} shards=${shards}`,
      );
    }
  }
  assert.equal(budget(40, 0), 4);
  assert.equal(budget(36, 0), 5);
  assert.equal(budget(2 * FIXED_LANE_JOBS, 0), MAX_QUEUE_SHARDS);
  assert.equal(budget(20, 0), MAX_QUEUE_SHARDS);
});

void test("a saturated pool keeps only the shard minimum", () => {
  const cap = budget(200, 200);
  assert.equal(cap, MIN_QUEUE_SHARDS);
  assert.equal(selectQueueProcessShards(100, cap), 4);
  assert.equal(selectQueueProcessShards(QUEUE_WEIGHT, cap), 4);
});

void test("an idle peer allows twelve shards outside the burst reserve", () => {
  const usable = config.poolCapacity - config.burstReserve;
  assert.equal(budget(PRE_SELECTION_FIXED_JOBS, 0), MAX_QUEUE_SHARDS);
  const beside = MAX_QUEUE_SHARDS + FIXED_LANE_JOBS + PRE_SELECTION_FIXED_JOBS;
  const second = budget(beside, 0);
  assert.equal(second, 11);
  assert.ok(beside + POST_SELECTION_FIXED_JOBS + second <= usable);
});

void test("the pool read excludes the selecting job and counts queued jobs", async (t) => {
  const jobs = {
    [self]: [...Array<string>(13).fill("in_progress"), "queued", "completed"],
    [peer]: Array<string>(40).fill("queued"),
  };
  const { shards, stderr } = await captured(t, () =>
    readQueueShardBudget(CONFIG_PATH, env, api(jobs)),
  );
  assert.equal(stderr, `runner-pool: own=13 peer=40 max-shards=${shards}`);
  assert.equal(shards, MAX_TWO_LANE_SHARDS);
});

void test("an unreadable pool gives the static budget and a notice", async (t) => {
  const idle = api({ [self]: [], [peer]: [] });
  const http = (status: number, headers: Record<string, string> = {}) =>
    readQueueShardBudget(CONFIG_PATH, env, () =>
      Promise.resolve(new Response("{}", { status, headers })),
    );
  const cases: [RegExp, () => Promise<number>][] = [
    [/missing-token/u, () => readQueueShardBudget(CONFIG_PATH, { GITHUB_REPOSITORY: self }, idle)],
    [/http-5xx/u, () => http(503)],
    [/rate-limited/u, () => http(403, { "x-ratelimit-remaining": "0" })],
    [
      /network-error/u,
      () => readQueueShardBudget(CONFIG_PATH, env, () => Promise.reject(new Error("offline"))),
    ],
    [
      new RegExp(`${peer}: http-404`, "u"),
      () =>
        readQueueShardBudget(CONFIG_PATH, env, (url) =>
          url.includes(`/repos/${peer}/`)
            ? Promise.resolve(new Response("{}", { status: 404 }))
            : idle(url),
        ),
    ],
    [
      /runs-truncated.*raise maxRunsPerRepo/u,
      () =>
        readQueueShardBudget(CONFIG_PATH, env, () =>
          Promise.resolve(Response.json({ total_count: 40, workflow_runs: [] })),
        ),
    ],
    [
      /Unknown repository/u,
      () => readQueueShardBudget(CONFIG_PATH, { ...env, GITHUB_REPOSITORY: "a/fork" }, idle),
    ],
    [
      /Invalid config file/u,
      () => readQueueShardBudget(join(import.meta.dirname, "missing-pool.json"), env, idle),
    ],
  ];
  for (const [reason, run] of cases) {
    const { shards, stderr } = await captured(t, run);
    assert.equal(shards, MAX_TWO_LANE_SHARDS);
    assert.match(stderr, /^::notice::Runner pool unavailable/u);
    assert.match(stderr, reason);
  }
});

void test("more than fifteen active runs read cleanly without runs-truncated", async (t) => {
  const activeRuns = Array.from({ length: 20 }, (_, i) => ({ id: 100 + i }));
  const { shards, stderr } = await captured(t, () =>
    readQueueShardBudget(CONFIG_PATH, env, (url) => {
      if (url.includes(`/repos/${peer}/`)) {
        return Promise.resolve(
          Response.json(
            url.includes("/jobs?")
              ? { total_count: 0, jobs: [] }
              : { total_count: 0, workflow_runs: [] },
          ),
        );
      }
      if (url.includes("/jobs?")) {
        return Promise.resolve(
          Response.json({ total_count: 1, jobs: [{ id: 1, status: "in_progress" }] }),
        );
      }
      const rows = url.includes("status=in_progress") ? activeRuns : [];
      return Promise.resolve(Response.json({ total_count: rows.length, workflow_runs: rows }));
    }),
  );
  assert.doesNotMatch(stderr, /runs-truncated/u);
  assert.equal(stderr, `runner-pool: own=20 peer=0 max-shards=${MAX_QUEUE_SHARDS}`);
  assert.equal(shards, MAX_QUEUE_SHARDS);
});

void test("a stalled API stops at the request timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = (_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const pending = captured(t, () => readQueueShardBudget(CONFIG_PATH, env, stalled));
  t.mock.timers.tick(config.requestTimeoutMs);
  const { shards, stderr } = await pending;
  assert.equal(shards, MAX_TWO_LANE_SHARDS);
  assert.match(stderr, /request-timeout/u);
});
