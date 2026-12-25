import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_GRACE_MS,
  parseContext,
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

void test("cancels only older unfinished merge_group runs absent from live queue", () => {
  const runs = [
    makeRun(101, SHA_OLD_A, DEFAULT_GRACE_MS + 60_000),
    makeRun(102, SHA_OLD_B, DEFAULT_GRACE_MS, { status: "queued" }),
    makeRun(103, SHA_IN_QUEUE, DEFAULT_GRACE_MS + 600_000),
    makeRun(104, SHA_OWN, DEFAULT_GRACE_MS + 600_000),
    makeRun(200, SHA_OWN, 0),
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
});

void test("never cancels when queue read fails or snapshot is incomplete", () => {
  const old = [makeRun(101, SHA_OLD_A, 600_000)];
  assert.deepEqual(
    planObsoleteMergeGroupCancellations({
      queue: { status: "error", reason: "timeout" },
      runs: old,
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
    }).cancelIds,
    [],
  );
  assert.deepEqual(
    planObsoleteMergeGroupCancellations({
      queue: okQueue([SHA_OWN], { complete: false, totalCount: 101 }),
      runs: old,
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
    }).cancelIds,
    [],
  );
  assert.deepEqual(
    planObsoleteMergeGroupCancellations({
      queue: okQueue([SHA_OWN, "not-a-sha"]),
      runs: old,
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
    }).cancelIds,
    [],
  );
});

void test("never cancels when live queue is empty or has no head commits", () => {
  const old = [makeRun(101, SHA_OLD_A, 600_000)];
  assert.deepEqual(
    planObsoleteMergeGroupCancellations({
      queue: okQueue([], { totalCount: 0 }),
      runs: old,
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
    }).cancelIds,
    [],
  );
  assert.deepEqual(
    planObsoleteMergeGroupCancellations({
      queue: okQueue([], { totalCount: 4 }),
      runs: old,
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
    }).cancelIds,
    [],
  );
  assert.deepEqual(
    planObsoleteMergeGroupCancellations({
      queue: okQueue([SHA_IN_QUEUE]),
      runs: old,
      ownRunId: 200,
      ownHeadSha: SHA_OWN,
    }).cancelIds,
    [],
  );
});

void test("protects just-created runs, runs started after queue read, and retries", () => {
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
});

void test("never cancels own run even if own head sha differs", () => {
  const plan = planObsoleteMergeGroupCancellations({
    queue: okQueue([SHA_OWN]),
    runs: [makeRun(200, SHA_OLD_A, 600_000)],
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
  });
  assert.deepEqual(plan.cancelIds, []);
});

void test("parseQueueResponse handles mixed entries, empty, pagination, and errors", () => {
  const good = parseQueueResponse(
    {
      data: {
        repository: {
          mergeQueue: {
            entries: {
              totalCount: 3,
              pageInfo: { hasNextPage: false },
              nodes: [
                { headCommit: { oid: SHA_OWN } },
                { headCommit: { oid: SHA_IN_QUEUE } },
                { state: "QUEUED", headCommit: null },
              ],
            },
          },
        },
      },
    },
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
    {
      data: {
        repository: {
          mergeQueue: {
            entries: {
              totalCount: 101,
              pageInfo: { hasNextPage: true },
              nodes: [{ headCommit: { oid: SHA_OWN } }],
            },
          },
        },
      },
    },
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
    parseQueueResponse(
      {
        data: {
          repository: {
            mergeQueue: {
              entries: {
                totalCount: 1,
                pageInfo: { hasNextPage: false },
                nodes: [{ headCommit: { oid: "BAD" } }],
              },
            },
          },
        },
      },
      "main",
      NOW,
    ).status,
    "error",
  );
});

void test("parseQueueResponse allows null headCommit only in QUEUED state", () => {
  const queueOf = (nodes: readonly unknown[]) =>
    parseQueueResponse(
      {
        data: {
          repository: {
            mergeQueue: {
              entries: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        },
      },
      "main",
      NOW,
    );

  assert.deepEqual(queueOf([{ state: "QUEUED", headCommit: null }]), {
    status: "ok",
    readStartedAtMs: NOW,
    baseBranch: "main",
    complete: true,
    totalCount: 1,
    headShas: [],
  });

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
    const parsed = queueOf([{ state: "AWAITING_CHECKS", headCommit: { oid: SHA_OWN } }, node]);
    assert.equal(parsed.status, "error", `expected error for ${JSON.stringify(node)}`);
    assert.deepEqual(
      planObsoleteMergeGroupCancellations({
        queue: parsed,
        runs: [makeRun(101, SHA_OLD_A, 600_000)],
        ownRunId: 200,
        ownHeadSha: SHA_OWN,
      }).cancelIds,
      [],
    );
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

void test("parseContext rejects non-merge_group and malformed env values", () => {
  const baseEnv = {
    GITHUB_EVENT_NAME: "merge_group",
    GITHUB_REPOSITORY: "swarm-ax/agent-orchestration",
    WORKFLOW_FILE: "validate.yml",
    GITHUB_RUN_ID: "200",
    GITHUB_SHA: SHA_OWN,
    GITHUB_EVENT_PATH: "/tmp/ev.json",
  };
  const read = () => JSON.stringify({ merge_group: { base_ref: "refs/heads/main" } });
  assert.deepEqual(parseContext(baseEnv, read), {
    owner: "swarm-ax",
    repo: "agent-orchestration",
    baseBranch: "main",
    workflowFile: "validate.yml",
    ownRunId: 200,
    ownHeadSha: SHA_OWN,
  });
  assert.equal(
    typeof parseContext({ ...baseEnv, GITHUB_EVENT_NAME: "pull_request" }, read),
    "string",
  );
  assert.equal(typeof parseContext({ ...baseEnv, WORKFLOW_FILE: "../bad.yml" }, read), "string");
  assert.equal(typeof parseContext({ ...baseEnv, GITHUB_RUN_ID: "abc" }, read), "string");
  assert.equal(typeof parseContext({ ...baseEnv, GITHUB_SHA: "short" }, read), "string");
  assert.equal(
    typeof parseContext(baseEnv, () => JSON.stringify({ merge_group: { base_ref: "main" } })),
    "string",
  );
});

void test("runCancelObsoleteMergeGroups cancels obsolete runs and tolerates errors", () => {
  const env = {
    GITHUB_EVENT_NAME: "merge_group",
    GITHUB_REPOSITORY: "swarm-ax/agent-orchestration",
    WORKFLOW_FILE: "validate.yml",
    GITHUB_RUN_ID: "200",
    GITHUB_SHA: SHA_OWN,
    GITHUB_EVENT_PATH: "ev.json",
  };
  const posts: string[] = [];
  const logs: string[] = [];
  const events: string[] = [];
  const clockTicks = [NOW, NOW + 30_000];
  let tick = 0;
  const deps: CancelDeps = {
    readFile: () => JSON.stringify({ merge_group: { base_ref: "refs/heads/main" } }),
    nowMs: () => {
      events.push("now");
      return clockTicks[tick++] ?? NOW + 30_000;
    },
    ghGraphql: (query) => {
      events.push("graphql");
      assert.match(query, /\bstate\b/u);
      return {
        data: {
          repository: {
            mergeQueue: {
              entries: {
                totalCount: 2,
                pageInfo: { hasNextPage: false },
                nodes: [
                  { state: "AWAITING_CHECKS", headCommit: { oid: SHA_OWN } },
                  { state: "AWAITING_CHECKS", headCommit: { oid: SHA_IN_QUEUE } },
                ],
              },
            },
          },
        },
      };
    },
    ghRest: (method, path) => {
      if (method === "GET") {
        return {
          workflow_runs: [
            {
              id: 10,
              event: "merge_group",
              status: "in_progress",
              head_sha: SHA_OLD_A,
              head_branch: "gh-readonly-queue/main/pr-10-0",
              created_at: new Date(NOW - 300_000).toISOString(),
            },
            {
              id: 11,
              event: "merge_group",
              status: "queued",
              head_sha: SHA_RACE,
              head_branch: "gh-readonly-queue/main/pr-11-0",
              created_at: new Date(NOW - 10_000).toISOString(),
            },
            {
              id: 12,
              event: "merge_group",
              status: "in_progress",
              head_sha: SHA_IN_QUEUE,
              head_branch: "gh-readonly-queue/main/pr-12-0",
              created_at: new Date(NOW - 600_000).toISOString(),
            },
          ],
        };
      }
      posts.push(path);
      throw new Error("403");
    },
    log: (line) => logs.push(line),
  };
  const plan = runCancelObsoleteMergeGroups(env, deps);
  assert.deepEqual(events.slice(0, 2), ["now", "graphql"]);
  assert.deepEqual(plan.cancelIds, [10]);
  assert.deepEqual(posts, ["repos/swarm-ax/agent-orchestration/actions/runs/10/cancel"]);
  assert.deepEqual(logs, ["::notice::Could not cancel run 10"]);

  let restCalled = false;
  const failed = runCancelObsoleteMergeGroups(env, {
    ...deps,
    ghGraphql: () => {
      throw new Error("network");
    },
    ghRest: () => {
      restCalled = true;
      return {};
    },
  });
  assert.deepEqual(failed.cancelIds, []);
  assert.equal(restCalled, false);

  let restCalledOnNull = false;
  const nullAwaiting = runCancelObsoleteMergeGroups(env, {
    ...deps,
    ghGraphql: () => ({
      data: {
        repository: {
          mergeQueue: {
            entries: {
              totalCount: 2,
              pageInfo: { hasNextPage: false },
              nodes: [
                { state: "AWAITING_CHECKS", headCommit: { oid: SHA_OWN } },
                { state: "AWAITING_CHECKS", headCommit: null },
              ],
            },
          },
        },
      },
    }),
    ghRest: () => {
      restCalledOnNull = true;
      return {};
    },
  });
  assert.deepEqual(nullAwaiting.cancelIds, []);
  assert.equal(restCalledOnNull, false);
});
