import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_GRACE_MS,
  GRACE_MS_ENV,
  parseContext,
  parseGraceMs,
  parseQueueResponse,
  parseWorkflowRunsResponse,
  planObsoleteMergeGroupCancellations,
  runCancelObsoleteMergeGroups,
  type CancelDeps,
  type MergeGroupRun,
  type QueueSnapshot,
} from "./cancel-obsolete-merge-groups.ts";

const SHA_OWN = "1".repeat(40);
const SHA_IN_QUEUE = "2".repeat(40);
const SHA_OLD_A = "a".repeat(40);
const SHA_OLD_B = "b".repeat(40);
const SHA_RACE = "c".repeat(40);
const NOW = Date.parse("2026-12-25T11:05:00Z");
const TARGET_PATHS = ["native-engine.yml", "typescript.yml", "validate.yml"];
const ALL_ACTIVE = ["queued", "in_progress", "waiting", "pending", "requested"];

const makeRun = (
  id: number,
  headSha: string,
  ageMs: number,
  extra: Partial<MergeGroupRun> = {},
): MergeGroupRun => ({
  id,
  event: "merge_group",
  status: "in_progress",
  headSha,
  headBranch: `gh-readonly-queue/main/pr-${id}-${"0".repeat(40)}`,
  path: ".github/workflows/validate.yml",
  createdAtMs: NOW - ageMs,
  ...extra,
});

const makeRawRun = (
  id: number,
  headSha: string,
  ageMs: number,
  status = "in_progress",
  extra: Record<string, unknown> = {},
) => ({
  id,
  event: "merge_group",
  status,
  head_sha: headSha,
  head_branch: `gh-readonly-queue/main/pr-${id}-${"0".repeat(40)}`,
  path: ".github/workflows/validate.yml",
  created_at: new Date(NOW - ageMs).toISOString(),
  ...extra,
});

const okQueue = (
  headShas: readonly string[],
  extra: Partial<Extract<QueueSnapshot, { status: "ok" }>> = {},
): QueueSnapshot => ({
  status: "ok",
  readStartedAtMs: NOW,
  baseBranch: "main",
  complete: true,
  totalCount: headShas.length,
  headShas,
  ...extra,
});

const queuePage = (
  nodes: readonly unknown[],
  totalCount: number,
  hasNextPage = false,
  endCursor: string | null = null,
) => ({
  data: {
    repository: {
      mergeQueue: { entries: { totalCount, pageInfo: { hasNextPage, endCursor }, nodes } },
    },
  },
});

const baseEnv = {
  GITHUB_EVENT_NAME: "merge_group",
  GITHUB_REPOSITORY: "swarm-ax/agent-orchestration",
  WORKFLOW_FILES: "native-engine.yml,typescript.yml,validate.yml",
  GITHUB_RUN_ID: "200",
  GITHUB_SHA: SHA_OWN,
  GITHUB_EVENT_PATH: "ev.json",
};

const readMergeGroupEvent = () => JSON.stringify({ merge_group: { base_ref: "refs/heads/main" } });

void test("live SHA is never cancelled (queued, in_progress, or own SHA)", () => {
  const runs = [
    makeRun(101, SHA_OLD_A, DEFAULT_GRACE_MS + 60_000),
    makeRun(102, SHA_OLD_B, DEFAULT_GRACE_MS, { status: "queued" }),
    makeRun(103, SHA_IN_QUEUE, DEFAULT_GRACE_MS + 600_000, { status: "in_progress" }),
    makeRun(104, SHA_IN_QUEUE, DEFAULT_GRACE_MS + 600_000, { status: "queued" }),
    makeRun(200, SHA_OWN, DEFAULT_GRACE_MS + 600_000, { status: "in_progress" }),
    makeRun(201, SHA_OWN, DEFAULT_GRACE_MS + 600_000, { status: "queued" }),
    makeRun(105, SHA_OLD_A, DEFAULT_GRACE_MS + 600_000, { status: "completed" }),
    makeRun(106, SHA_OLD_A, DEFAULT_GRACE_MS + 600_000, { event: "pull_request" }),
    makeRun(107, SHA_OLD_A, DEFAULT_GRACE_MS + 600_000, {
      headBranch: "gh-readonly-queue/release/pr-107-x",
    }),
    makeRun(108, SHA_OLD_A, DEFAULT_GRACE_MS + 600_000, { headBranch: "feature/x" }),
    makeRun(101, SHA_OLD_A, DEFAULT_GRACE_MS + 60_000),
  ];
  const plan = planObsoleteMergeGroupCancellations({
    queue: okQueue([SHA_OWN, SHA_IN_QUEUE], { totalCount: 5 }),
    runs,
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
    workflowFiles: TARGET_PATHS,
  });
  assert.deepEqual(plan.cancelIds, [101, 102]);
  assert.equal(plan.failedClosed, false);
});

void test("evicted run cancels other evicted runs but never its own run id (defect b, F11)", () => {
  const runs = [
    makeRun(200, SHA_OWN, DEFAULT_GRACE_MS + 10_000, { status: "in_progress" }),
    makeRun(101, SHA_OLD_A, DEFAULT_GRACE_MS + 10_000, { status: "queued" }),
    makeRun(102, SHA_IN_QUEUE, DEFAULT_GRACE_MS + 600_000, { status: "in_progress" }),
    makeRun(202, SHA_OWN, DEFAULT_GRACE_MS - 1, { status: "in_progress" }),
    makeRun(203, SHA_OWN, DEFAULT_GRACE_MS + 10_000, { status: "waiting" }),
  ];
  const plan = planObsoleteMergeGroupCancellations({
    queue: okQueue([SHA_IN_QUEUE]),
    runs,
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
    workflowFiles: TARGET_PATHS,
  });
  assert.deepEqual(plan.cancelIds, [101, 203]);
  assert.ok(!plan.cancelIds.includes(200));
  assert.equal(plan.failedClosed, false);
});

void test("on push event skips runs whose head_sha equals GITHUB_SHA (F7)", () => {
  const runs = [
    makeRun(101, SHA_OWN, DEFAULT_GRACE_MS + 60_000),
    makeRun(102, SHA_OLD_A, DEFAULT_GRACE_MS + 60_000),
  ];
  const plan = planObsoleteMergeGroupCancellations({
    queue: okQueue([], { totalCount: 0 }),
    runs,
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
    eventName: "push",
    workflowFiles: TARGET_PATHS,
  });
  assert.deepEqual(plan.cancelIds, [102]);
  assert.equal(plan.failedClosed, false);
});

void test("empty queue (totalCount 0) cancels obsolete runs (defect c)", () => {
  const runs = [
    makeRun(101, SHA_OLD_A, DEFAULT_GRACE_MS + 5_000),
    makeRun(102, SHA_OLD_B, DEFAULT_GRACE_MS, { status: "queued" }),
    makeRun(103, SHA_RACE, DEFAULT_GRACE_MS - 1, { status: "queued" }),
  ];
  const plan = planObsoleteMergeGroupCancellations({
    queue: okQueue([], { totalCount: 0 }),
    runs,
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
    workflowFiles: TARGET_PATHS,
  });
  assert.deepEqual(plan.cancelIds, [101, 102]);
  assert.equal(plan.failedClosed, false);
});

void test("fails closed when queue read fails, is incomplete, or has malformed SHA", () => {
  const old = [makeRun(101, SHA_OLD_A, 600_000)];
  for (const queue of [
    { status: "error", reason: "timeout" } as const,
    okQueue([SHA_OWN], { complete: false, totalCount: 101 }),
    okQueue([SHA_OWN, "not-a-sha"]),
  ]) {
    const plan = planObsoleteMergeGroupCancellations({
      queue,
      runs: old,
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
      workflowFiles: TARGET_PATHS,
    });
    assert.deepEqual(plan.cancelIds, []);
    assert.equal(plan.failedClosed, true);
  }
});

void test("grace uses createdAtMs by default and runStartedAtMs only when runAttempt > 1 (defect d, F8)", () => {
  assert.equal(DEFAULT_GRACE_MS, 20_000);
  assert.equal(parseGraceMs({}), 20_000);
  assert.equal(parseGraceMs({ [GRACE_MS_ENV]: "0" }), 0);
  assert.equal(parseGraceMs({ [GRACE_MS_ENV]: "30000" }), 30_000);
  assert.equal(typeof parseGraceMs({ [GRACE_MS_ENV]: "-1" }), "string");
  assert.equal(typeof parseGraceMs({ [GRACE_MS_ENV]: "abc" }), "string");

  const runs = [
    makeRun(301, SHA_RACE, DEFAULT_GRACE_MS - 1),
    makeRun(302, SHA_RACE, -5_000),
    // Synthetic F8: attempt=1 with runStartedAt > createdAt still uses createdAtMs (cancelled).
    makeRun(303, SHA_OLD_A, DEFAULT_GRACE_MS + 600_000, {
      runAttempt: 1,
      runStartedAtMs: NOW - 5_000,
    }),
    // Missing runAttempt also uses createdAtMs (cancelled).
    makeRun(304, SHA_OLD_B, DEFAULT_GRACE_MS + 600_000, { runStartedAtMs: NOW - 5_000 }),
    // Re-run (attempt=2) started recently is spared.
    makeRun(305, SHA_OLD_A, DEFAULT_GRACE_MS + 600_000, {
      runAttempt: 2,
      runStartedAtMs: NOW - 5_000,
    }),
    // Re-run (attempt=2) started exactly grace ago is cancelled.
    makeRun(306, SHA_OLD_B, DEFAULT_GRACE_MS + 600_000, {
      runAttempt: 2,
      runStartedAtMs: NOW - DEFAULT_GRACE_MS,
    }),
    // Re-run (attempt=2) with NaN runStartedAtMs is spared.
    makeRun(307, SHA_OLD_A, DEFAULT_GRACE_MS + 600_000, {
      runAttempt: 2,
      runStartedAtMs: Number.NaN,
    }),
  ];
  const plan = planObsoleteMergeGroupCancellations({
    queue: okQueue([SHA_OWN]),
    runs,
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
    workflowFiles: TARGET_PATHS,
  });
  assert.deepEqual(plan.cancelIds, [303, 304, 306]);

  const overridden = planObsoleteMergeGroupCancellations({
    queue: okQueue([SHA_OWN]),
    runs: [makeRun(301, SHA_RACE, 5_000)],
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
    graceMs: 5_000,
    workflowFiles: TARGET_PATHS,
  });
  assert.deepEqual(overridden.cancelIds, [301]);
});

void test("parseQueueResponse handles mixed entries, empty, pagination, and errors", () => {
  const good = parseQueueResponse(
    queuePage(
      [
        { headCommit: { oid: SHA_OWN } },
        { headCommit: { oid: SHA_IN_QUEUE } },
        { state: "QUEUED", headCommit: null },
      ],
      3,
    ),
    "main",
    NOW,
  );
  assert.deepEqual(good, {
    status: "ok",
    readStartedAtMs: NOW,
    baseBranch: "main",
    complete: true,
    totalCount: 3,
    headShas: [SHA_OWN, SHA_IN_QUEUE],
  });
  const paged = parseQueueResponse(
    queuePage([{ headCommit: { oid: SHA_OWN } }], 101, true, "c1"),
    "main",
    NOW,
  );
  assert.equal(paged.status === "ok" && paged.complete, false);
  assert.equal(parseQueueResponse({ errors: [{ message: "boom" }] }, "main", NOW).status, "error");
  assert.equal(
    parseQueueResponse({ data: { repository: { mergeQueue: null } } }, "main", NOW).status,
    "error",
  );
  assert.equal(parseQueueResponse("bad", "main", NOW).status, "error");
  assert.equal(
    parseQueueResponse(queuePage([{ headCommit: { oid: "BAD" } }], 1), "main", NOW).status,
    "error",
  );
});

void test("parseQueueResponse allows null headCommit only in QUEUED state", () => {
  assert.deepEqual(
    parseQueueResponse(queuePage([{ state: "QUEUED", headCommit: null }], 1), "main", NOW),
    {
      status: "ok",
      readStartedAtMs: NOW,
      baseBranch: "main",
      complete: true,
      totalCount: 1,
      headShas: [],
    },
  );
  for (const node of [
    { state: "AWAITING_CHECKS", headCommit: null },
    { state: "MERGEABLE", headCommit: null },
    { state: "LOCKED", headCommit: null },
    { state: "UNMERGEABLE", headCommit: null },
    { state: "FUTURE_STATE", headCommit: null },
    { state: null, headCommit: null },
    { headCommit: null },
    { state: "AWAITING_CHECKS" },
  ]) {
    const parsed = parseQueueResponse(
      queuePage([{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_OWN } }, node], 2),
      "main",
      NOW,
    );
    assert.equal(parsed.status, "error", `expected error for ${JSON.stringify(node)}`);
  }
});

void test("parseWorkflowRunsResponse parses path and run_attempt safely (F8, F9)", () => {
  assert.equal(parseWorkflowRunsResponse({}), undefined);
  const parsed = parseWorkflowRunsResponse({
    workflow_runs: [
      null,
      makeRawRun(0, SHA_OLD_A, 60_000, "queued"),
      makeRawRun(55, SHA_OLD_A, 60_000, "queued", {
        path: ".github/workflows/validate.yml",
        run_attempt: 2,
        run_started_at: "2026-12-25T10:01:00Z",
      }),
      makeRawRun(56, SHA_OLD_B, 60_000, "queued", {
        path: 123,
        run_attempt: "2",
      }),
      makeRawRun(57, SHA_OLD_B, 60_000, "queued", {
        path: undefined,
        run_attempt: 1.5,
      }),
    ],
  });
  assert.deepEqual(
    parsed?.map((r) => ({ id: r.id, path: r.path, runAttempt: r.runAttempt })),
    [
      { id: 55, path: ".github/workflows/validate.yml", runAttempt: 2 },
      { id: 56, path: undefined, runAttempt: undefined },
      { id: 57, path: undefined, runAttempt: undefined },
    ],
  );
});

void test("parseContext accepts merge_group, push to main, and workflow_run", () => {
  assert.deepEqual(parseContext(baseEnv, readMergeGroupEvent), {
    eventName: "merge_group",
    owner: "swarm-ax",
    repo: "agent-orchestration",
    baseBranch: "main",
    workflowFiles: TARGET_PATHS,
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
  });
  assert.deepEqual(
    parseContext({ ...baseEnv, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" }, () =>
      JSON.stringify({ ref: "refs/heads/main" }),
    ),
    {
      eventName: "push",
      owner: "swarm-ax",
      repo: "agent-orchestration",
      baseBranch: "main",
      workflowFiles: TARGET_PATHS,
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
    },
  );
  assert.deepEqual(
    parseContext({ ...baseEnv, GITHUB_EVENT_NAME: "workflow_run", DEFAULT_BRANCH: "main" }, () =>
      JSON.stringify({ repository: { default_branch: "main" } }),
    ),
    {
      eventName: "workflow_run",
      owner: "swarm-ax",
      repo: "agent-orchestration",
      baseBranch: "main",
      workflowFiles: TARGET_PATHS,
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
    },
  );
  assert.equal(
    typeof parseContext({ ...baseEnv, GITHUB_EVENT_NAME: "pull_request" }, readMergeGroupEvent),
    "string",
  );
  assert.equal(
    typeof parseContext({ ...baseEnv, WORKFLOW_FILES: "../bad.yml" }, readMergeGroupEvent),
    "string",
  );
  assert.equal(
    typeof parseContext({ ...baseEnv, GITHUB_RUN_ID: "abc" }, readMergeGroupEvent),
    "string",
  );
  assert.equal(
    typeof parseContext({ ...baseEnv, GITHUB_SHA: "short" }, readMergeGroupEvent),
    "string",
  );
  assert.equal(
    typeof parseContext(baseEnv, () => JSON.stringify({ merge_group: { base_ref: "main" } })),
    "string",
  );
});

void test("repo-level listing covers all 5 active statuses, paginates >100, and filters exact workflow path (F9)", () => {
  const getPaths: string[] = [];
  const posts: string[] = [];
  const graphqlCursors: (string | undefined)[] = [];
  const qNodesPage1 = Array.from({ length: 100 }, (_, i) => ({
    state: "AWAITING_CHECKS",
    headCommit: { oid: (i + 1).toString(16).padStart(40, "0") },
  }));
  const qNodesPage2 = [{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_IN_QUEUE } }];
  const liveRunId = 9001;
  const oldRunIds = Array.from({ length: 105 }, (_, i) => 1000 + i);
  const deps: CancelDeps = {
    readFile: readMergeGroupEvent,
    nowMs: () => NOW,
    ghGraphql: (query, vars) => {
      assert.match(query, /\bstate\b/u);
      assert.match(query, /\bendCursor\b/u);
      graphqlCursors.push(vars.after);
      if (vars.after === undefined) return queuePage(qNodesPage1, 101, true, "cursor-1");
      assert.equal(vars.after, "cursor-1");
      return queuePage(qNodesPage2, 101, false, null);
    },
    ghRest: (method, path) => {
      if (method === "GET") {
        getPaths.push(path);
        if (path.includes("status=queued&") && path.endsWith("&page=1")) {
          return {
            total_count: 109,
            workflow_runs: [
              makeRawRun(liveRunId, SHA_IN_QUEUE, 600_000, "queued"),
              // Foreign workflow run -> must not be cancelled.
              makeRawRun(9002, SHA_OLD_A, 600_000, "queued", {
                path: ".github/workflows/other.yml",
              }),
              // Canceller's own workflow run with dead SHA -> must not be cancelled.
              makeRawRun(9003, SHA_OLD_A, 600_000, "queued", {
                path: ".github/workflows/cancel-obsolete-merge-groups.yml",
              }),
              // Missing path -> dropped, not cancelled.
              makeRawRun(9004, SHA_OLD_A, 600_000, "queued", { path: undefined }),
              ...oldRunIds.slice(0, 96).map((id) => makeRawRun(id, SHA_OLD_A, 600_000, "queued")),
            ],
          };
        }
        if (path.includes("status=queued&") && path.endsWith("&page=2")) {
          return {
            total_count: 109,
            workflow_runs: oldRunIds
              .slice(96)
              .map((id) => makeRawRun(id, SHA_OLD_B, 600_000, "queued")),
          };
        }
        return { total_count: 0, workflow_runs: [] };
      }
      posts.push(path);
      return {};
    },
    log: () => {},
  };

  const plan = runCancelObsoleteMergeGroups(baseEnv, deps);
  assert.deepEqual(graphqlCursors, [undefined, "cursor-1"]);
  assert.equal(plan.failedClosed, false);
  assert.deepEqual(plan.cancelIds, oldRunIds);
  for (const spared of [liveRunId, 9002, 9003, 9004]) {
    assert.ok(!plan.cancelIds.includes(spared), `expected ${spared} to be spared`);
  }
  assert.equal(posts.length, 105);

  for (const st of ALL_ACTIVE) {
    assert.ok(
      getPaths.some(
        (p) =>
          p.includes("repos/swarm-ax/agent-orchestration/actions/runs?") &&
          p.includes(`status=${st}&`),
      ),
      `expected repo-level status=${st} query`,
    );
  }
  for (const p of getPaths) {
    assert.ok(!p.includes("/actions/workflows/"), `unexpected workflow-level listing: ${p}`);
    assert.match(p, /event=merge_group/u);
    assert.match(p, /per_page=100\b/u);
    assert.match(p, /page=\d+\b/u);
  }
});

void test("retries GraphQL snapshot on changing totalCount with fresh state, and fails closed after retries (F4 M5, F10)", () => {
  const sleeps: number[] = [];
  const cursors: (string | undefined)[] = [];
  const ticks = [NOW, NOW + 3_600_000];
  let tickIdx = 0;

  // First attempt: totalCount changes 2 -> 3. Second attempt: clean empty queue -> succeeds!
  let attemptCall = 0;
  const okAfterRetry = runCancelObsoleteMergeGroups(baseEnv, {
    readFile: readMergeGroupEvent,
    nowMs: () => ticks[tickIdx++] ?? NOW + 3_600_000,
    sleep: (ms) => sleeps.push(ms),
    ghGraphql: (_q, vars) => {
      cursors.push(vars.after);
      attemptCall++;
      if (attemptCall === 1) {
        return queuePage(
          [{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_OLD_A } }],
          2,
          true,
          "c1",
        );
      }
      if (attemptCall === 2) {
        return queuePage(
          [{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_OLD_B } }],
          3,
          false,
          null,
        );
      }
      assert.equal(vars.after, undefined, "retry must restart from page 1");
      return queuePage([], 0, false, null);
    },
    ghRest: (method, path) => {
      if (method === "GET" && path.includes("status=in_progress&")) {
        return {
          total_count: 2,
          workflow_runs: [
            makeRawRun(10, SHA_OLD_A, 300_000),
            // Non-live run created 1s before NOW (within 20s grace): must be spared (kills M16).
            makeRawRun(11, SHA_RACE, 1_000),
          ],
        };
      }
      if (method === "GET") return { total_count: 0, workflow_runs: [] };
      return {};
    },
    log: () => {},
  });
  assert.deepEqual(cursors, [undefined, "c1", undefined]);
  assert.equal(sleeps.length, 1);
  assert.equal(okAfterRetry.failedClosed, false);
  assert.deepEqual(okAfterRetry.cancelIds, [10]);

  // Always-changing totalCount: retries twice (3 attempts total) then fails closed (kills M5).
  let failingCalls = 0;
  const failingSleeps: number[] = [];
  const posts: string[] = [];
  const failedAfterRetries = runCancelObsoleteMergeGroups(baseEnv, {
    readFile: readMergeGroupEvent,
    nowMs: () => NOW,
    sleep: (ms) => failingSleeps.push(ms),
    ghGraphql: (_q, vars) => {
      failingCalls++;
      return vars.after === undefined
        ? queuePage(
            [{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_IN_QUEUE } }],
            2,
            true,
            "c1",
          )
        : queuePage([{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_OLD_B } }], 3, false, null);
    },
    ghRest: (method, path) => {
      if (method === "POST") posts.push(path);
      return { total_count: 0, workflow_runs: [] };
    },
    log: () => {},
  });
  assert.equal(failingCalls, 6);
  assert.equal(failingSleeps.length, 2);
  assert.equal(failedAfterRetries.failedClosed, true);
  assert.deepEqual(failedAfterRetries.cancelIds, []);
  assert.deepEqual(posts, []);
});

void test("runCancelObsoleteMergeGroups fails closed on queue errors, incomplete snapshots, and the queue page cap (M12)", () => {
  const mkDeps = (overrides: Partial<CancelDeps>, posts: string[]): CancelDeps => ({
    readFile: readMergeGroupEvent,
    nowMs: () => NOW,
    sleep: () => {},
    ghGraphql: () =>
      queuePage([{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_IN_QUEUE } }], 1),
    ghRest: (method, path) => {
      if (method === "POST") posts.push(path);
      return { total_count: 0, workflow_runs: [] };
    },
    log: () => {},
    ...overrides,
  });

  const assertFailClosed = (overrides: Partial<CancelDeps>) => {
    const posts: string[] = [];
    const plan = runCancelObsoleteMergeGroups(baseEnv, mkDeps(overrides, posts));
    assert.equal(plan.failedClosed, true);
    assert.deepEqual(plan.cancelIds, []);
    assert.deepEqual(posts, []);
  };
  assertFailClosed({ ghGraphql: () => ({ errors: [{ message: "rate limited" }] }) });
  assertFailClosed({
    ghGraphql: () => {
      throw new Error("network");
    },
  });
  assertFailClosed({
    ghGraphql: () =>
      queuePage([{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_IN_QUEUE } }], 5, true, null),
  });
  assertFailClosed({
    ghGraphql: () =>
      queuePage([{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_IN_QUEUE } }], 2, false, null),
  });
  assertFailClosed({
    ghGraphql: () =>
      queuePage(
        [
          { state: "AWAITING_CHECKS", headCommit: { oid: SHA_OWN } },
          { state: "AWAITING_CHECKS", headCommit: null },
        ],
        2,
      ),
  });
  // Kills M12: 20 pages all reporting hasNextPage: true must fail closed.
  let pagesFetched = 0;
  assertFailClosed({
    ghGraphql: () => {
      pagesFetched++;
      return queuePage(
        [{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_IN_QUEUE } }],
        2500,
        true,
        `cursor-${pagesFetched}`,
      );
    },
  });
  assert.equal(pagesFetched, 20);
});

void test("a short runs page preserves live runs and still sweeps the next status", () => {
  const posts: string[] = [];
  const logs: string[] = [];
  const plan = runCancelObsoleteMergeGroups(baseEnv, {
    readFile: readMergeGroupEvent,
    nowMs: () => NOW,
    ghGraphql: () => queuePage([{ headCommit: { oid: SHA_IN_QUEUE } }], 1),
    ghRest: (method, path) => {
      if (method === "POST") {
        posts.push(path);
        return {};
      }
      if (path.includes("status=queued&")) {
        return {
          total_count: 3,
          workflow_runs: path.endsWith("&page=1")
            ? [
                makeRawRun(10, SHA_OLD_A, 600_000, "queued"),
                makeRawRun(11, SHA_IN_QUEUE, 600_000, "queued"),
              ]
            : [],
        };
      }
      if (path.includes("status=in_progress&"))
        return { total_count: 1, workflow_runs: [makeRawRun(12, SHA_OLD_B, 600_000)] };
      return { total_count: 0, workflow_runs: [] };
    },
    log: (line) => logs.push(line),
  });
  assert.equal(plan.failedClosed, false);
  assert.deepEqual(plan.cancelIds, [10, 12]);
  assert.deepEqual(posts, [
    "repos/swarm-ax/agent-orchestration/actions/runs/10/cancel",
    "repos/swarm-ax/agent-orchestration/actions/runs/12/cancel",
  ]);
  assert.equal(logs[0], "::notice::incomplete workflow runs page (queued): truncated at 2/3");
});

void test("a capped runs listing still sweeps the candidates read", () => {
  const posts: string[] = [];
  const logs: string[] = [];
  let pagesFetched = 0;
  const plan = runCancelObsoleteMergeGroups(baseEnv, {
    readFile: readMergeGroupEvent,
    nowMs: () => NOW,
    ghGraphql: () => queuePage([{ headCommit: { oid: SHA_IN_QUEUE } }], 1),
    ghRest: (method, path) => {
      if (method === "POST") {
        posts.push(path);
        return {};
      }
      if (path.includes("status=in_progress&")) {
        pagesFetched++;
        return {
          total_count: 21,
          workflow_runs: [
            makeRawRun(300 + pagesFetched, pagesFetched === 20 ? SHA_OLD_A : SHA_IN_QUEUE, 600_000),
          ],
        };
      }
      return { total_count: 0, workflow_runs: [] };
    },
    log: (line) => logs.push(line),
  });
  assert.equal(pagesFetched, 20);
  assert.equal(plan.failedClosed, false);
  assert.deepEqual(plan.cancelIds, [320]);
  assert.deepEqual(posts, ["repos/swarm-ax/agent-orchestration/actions/runs/320/cancel"]);
  assert.equal(
    logs[0],
    "::notice::incomplete workflow runs page (in_progress): exceeded 20 pages at 20/21",
  );
});

void test("malformed REST pages fail closed even after an earlier status supplied candidates", () => {
  for (const malformedPage of [
    () => ({ total_count: 1, workflow_runs: {} }),
    () => JSON.parse("{") as unknown,
  ]) {
    const posts: string[] = [];
    const plan = runCancelObsoleteMergeGroups(baseEnv, {
      readFile: readMergeGroupEvent,
      nowMs: () => NOW,
      ghGraphql: () => queuePage([], 0),
      ghRest: (method, path) => {
        if (method === "POST") {
          posts.push(path);
          return {};
        }
        if (path.includes("status=queued&"))
          return {
            total_count: 1,
            workflow_runs: [makeRawRun(10, SHA_OLD_A, 600_000, "queued")],
          };
        return malformedPage();
      },
      log: () => {},
    });
    assert.equal(plan.failedClosed, true);
    assert.equal(plan.reason, "malformed workflow runs response");
    assert.deepEqual(plan.cancelIds, []);
    assert.deepEqual(posts, []);
  }
});

void test("runCancelObsoleteMergeGroups tolerates individual POST cancel errors and cleans empty queue", () => {
  const posts: string[] = [];
  const logs: string[] = [];
  const deps: CancelDeps = {
    readFile: readMergeGroupEvent,
    nowMs: () => NOW,
    ghGraphql: () => queuePage([], 0, false, null),
    ghRest: (method, path) => {
      if (method === "GET") {
        if (path.includes("status=in_progress&")) {
          return { total_count: 1, workflow_runs: [makeRawRun(10, SHA_OLD_A, 300_000)] };
        }
        return { total_count: 0, workflow_runs: [] };
      }
      posts.push(path);
      throw new Error("403");
    },
    log: (line) => logs.push(line),
  };
  const plan = runCancelObsoleteMergeGroups(baseEnv, deps);
  assert.equal(plan.failedClosed, false);
  assert.deepEqual(plan.cancelIds, [10]);
  assert.deepEqual(posts, ["repos/swarm-ax/agent-orchestration/actions/runs/10/cancel"]);
  assert.deepEqual(logs, ["::notice::Could not cancel run 10"]);
});
