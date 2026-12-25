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
  createdAtMs: NOW - ageMs,
  ...extra,
});

const makeRawRun = (id: number, headSha: string, ageMs: number, status = "in_progress") => ({
  id,
  event: "merge_group",
  status,
  head_sha: headSha,
  head_branch: `gh-readonly-queue/main/pr-${id}-${"0".repeat(40)}`,
  created_at: new Date(NOW - ageMs).toISOString(),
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
      mergeQueue: {
        entries: { totalCount, pageInfo: { hasNextPage, endCursor }, nodes },
      },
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
  });
  assert.deepEqual(plan.cancelIds, [101, 102]);
  assert.equal(plan.failedClosed, false);
});

void test("evicted run cancels itself and other evicted runs (defect b)", () => {
  const runs = [
    makeRun(200, SHA_OWN, DEFAULT_GRACE_MS + 10_000, { status: "in_progress" }),
    makeRun(101, SHA_OLD_A, DEFAULT_GRACE_MS + 10_000, { status: "queued" }),
    makeRun(102, SHA_IN_QUEUE, DEFAULT_GRACE_MS + 600_000, { status: "in_progress" }),
    makeRun(202, SHA_OWN, DEFAULT_GRACE_MS - 1, { status: "in_progress" }),
  ];
  const plan = planObsoleteMergeGroupCancellations({
    queue: okQueue([SHA_IN_QUEUE]),
    runs,
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
  });
  assert.deepEqual(plan.cancelIds, [101, 200]);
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
    });
    assert.deepEqual(plan.cancelIds, []);
    assert.equal(plan.failedClosed, true);
  }
});

void test("grace period defaults to 20s, is honoured, and is overridable by env (defect d)", () => {
  assert.equal(DEFAULT_GRACE_MS, 20_000);
  assert.equal(parseGraceMs({}), 20_000);
  assert.equal(parseGraceMs({ [GRACE_MS_ENV]: "0" }), 0);
  assert.equal(parseGraceMs({ [GRACE_MS_ENV]: "30000" }), 30_000);
  assert.equal(typeof parseGraceMs({ [GRACE_MS_ENV]: "-1" }), "string");
  assert.equal(typeof parseGraceMs({ [GRACE_MS_ENV]: "abc" }), "string");

  const runs = [
    makeRun(301, SHA_RACE, DEFAULT_GRACE_MS - 1),
    makeRun(302, SHA_RACE, -5_000),
    makeRun(303, SHA_OLD_A, DEFAULT_GRACE_MS + 600_000, { runStartedAtMs: NOW - 10_000 }),
    makeRun(304, SHA_OLD_B, DEFAULT_GRACE_MS + 600_000, { runStartedAtMs: NOW - DEFAULT_GRACE_MS }),
    makeRun(305, SHA_OLD_A, DEFAULT_GRACE_MS + 600_000, { runStartedAtMs: Number.NaN }),
  ];
  const plan = planObsoleteMergeGroupCancellations({
    queue: okQueue([SHA_OWN]),
    runs,
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
  });
  assert.deepEqual(plan.cancelIds, [304]);

  const overridden = planObsoleteMergeGroupCancellations({
    queue: okQueue([SHA_OWN]),
    runs: [makeRun(301, SHA_RACE, 5_000)],
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
    graceMs: 5_000,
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

void test("parseWorkflowRunsResponse filters malformed items and keeps valid runs", () => {
  assert.equal(parseWorkflowRunsResponse({}), undefined);
  const parsed = parseWorkflowRunsResponse({
    workflow_runs: [
      null,
      {
        id: 0,
        event: "merge_group",
        status: "queued",
        head_sha: SHA_OLD_A,
        head_branch: "gh-readonly-queue/main/pr-1",
        created_at: "2026-12-25T10:00:00Z",
      },
      {
        id: 55,
        event: "merge_group",
        status: "queued",
        head_sha: SHA_OLD_A,
        head_branch: "gh-readonly-queue/main/pr-55-x",
        created_at: "2026-12-25T10:00:00Z",
        run_started_at: "2026-12-25T10:01:00Z",
      },
    ],
  });
  assert.deepEqual(parsed, [
    {
      id: 55,
      event: "merge_group",
      status: "queued",
      headSha: SHA_OLD_A,
      headBranch: "gh-readonly-queue/main/pr-55-x",
      createdAtMs: Date.parse("2026-12-25T10:00:00Z"),
      runStartedAtMs: Date.parse("2026-12-25T10:01:00Z"),
    },
  ]);
});

void test("parseContext accepts merge_group, push to main, and workflow_run", () => {
  assert.deepEqual(parseContext(baseEnv, readMergeGroupEvent), {
    owner: "swarm-ax",
    repo: "agent-orchestration",
    baseBranch: "main",
    workflowFiles: ["native-engine.yml", "typescript.yml", "validate.yml"],
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
  });
  assert.deepEqual(
    parseContext({ ...baseEnv, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" }, () =>
      JSON.stringify({ ref: "refs/heads/main" }),
    ),
    {
      owner: "swarm-ax",
      repo: "agent-orchestration",
      baseBranch: "main",
      workflowFiles: ["native-engine.yml", "typescript.yml", "validate.yml"],
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
    },
  );
  assert.deepEqual(
    parseContext({ ...baseEnv, GITHUB_EVENT_NAME: "workflow_run", DEFAULT_BRANCH: "main" }, () =>
      JSON.stringify({ repository: { default_branch: "main" } }),
    ),
    {
      owner: "swarm-ax",
      repo: "agent-orchestration",
      baseBranch: "main",
      workflowFiles: ["native-engine.yml", "typescript.yml", "validate.yml"],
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

void test("runCancelObsoleteMergeGroups queries only queued/in_progress across all 3 workflows and paginates >100 runs", () => {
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
        const isValidateQueued =
          path.includes("/validate.yml/runs?") && path.includes("status=queued");
        if (isValidateQueued && path.endsWith("&page=1")) {
          return {
            total_count: 106,
            workflow_runs: [
              makeRawRun(liveRunId, SHA_IN_QUEUE, 600_000, "queued"),
              ...oldRunIds.slice(0, 99).map((id) => makeRawRun(id, SHA_OLD_A, 600_000, "queued")),
            ],
          };
        }
        if (isValidateQueued && path.endsWith("&page=2")) {
          return {
            total_count: 106,
            workflow_runs: oldRunIds
              .slice(99)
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
  assert.ok(!plan.cancelIds.includes(liveRunId));
  assert.equal(posts.length, 105);

  for (const wf of ["native-engine.yml", "typescript.yml", "validate.yml"]) {
    assert.ok(
      getPaths.some((p) => p.includes(`workflows/${wf}/runs?`) && p.includes("status=queued")),
    );
    assert.ok(
      getPaths.some((p) => p.includes(`workflows/${wf}/runs?`) && p.includes("status=in_progress")),
    );
  }
  for (const p of getPaths) {
    assert.match(p, /event=merge_group/u);
    assert.match(p, /status=(queued|in_progress)\b/u);
    assert.match(p, /per_page=100\b/u);
    assert.match(p, /page=\d+\b/u);
  }
});

void test("runCancelObsoleteMergeGroups fails closed on GraphQL error or incomplete/truncated page", () => {
  const mkDeps = (overrides: Partial<CancelDeps>, posts: string[]): CancelDeps => ({
    readFile: readMergeGroupEvent,
    nowMs: () => NOW,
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
  assertFailClosed({
    ghRest: (method, path) => {
      if (method === "POST") {
        throw new Error(`unexpected cancel POST: ${path}`);
      }
      return path.endsWith("&page=1")
        ? { total_count: 105, workflow_runs: [makeRawRun(10, SHA_OLD_A, 600_000, "queued")] }
        : { total_count: 105, workflow_runs: [] };
    },
  });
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
        if (path.includes("native-engine.yml") && path.includes("status=in_progress")) {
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
