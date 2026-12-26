import assert from "node:assert/strict";
import test from "node:test";

import {
  parseQueueResponse,
  runCancelObsoleteMergeGroups,
} from "../cancel-obsolete-merge-groups.ts";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const LIVE = { state: "AWAITING_CHECKS", headCommit: { oid: "a".repeat(40) } };
const TRANSIENT = { state: "AWAITING_CHECKS", headCommit: null };

function queuePage(nodes: readonly unknown[], endCursor: string | null = null, totalCount = 2) {
  const entries = { totalCount, pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes };
  return { data: { repository: { mergeQueue: { entries } } } };
}

void test("malformed heads remain hard queue read errors", () => {
  for (const headCommit of [{}, { oid: "" }, { oid: null }, ""]) {
    const parsed = parseQueueResponse(
      queuePage([{ state: "AWAITING_CHECKS", headCommit }], null, 1),
      "main",
      NOW,
    );
    assert.equal(parsed.status, "error", JSON.stringify(headCommit));
    assert.equal(parsed.reason, "malformed headCommit.oid");
    assert.notEqual(parsed.transient, true);
  }
});

void test("only known non-queued states mark a missing head as transient", () => {
  for (const state of ["AWAITING_CHECKS", "LOCKED", "MERGEABLE", "UNMERGEABLE"]) {
    const parsed = parseQueueResponse(
      queuePage([{ state, headCommit: null }], null, 1),
      "main",
      NOW,
    );
    assert.equal(parsed.status, "error", state);
    assert.equal(parsed.transient, true, state);
  }
  for (const node of [{ state: null, headCommit: null }, { headCommit: null }]) {
    const parsed = parseQueueResponse(queuePage([node], null, 1), "main", NOW);
    assert.equal(parsed.status, "error", JSON.stringify(node));
    assert.notEqual(parsed.transient, true, JSON.stringify(node));
  }
});

for (const { name, pages, expectedCursors } of [
  {
    name: "the same page",
    pages: [queuePage([LIVE, TRANSIENT])],
    expectedCursors: [undefined],
  },
  {
    name: "the next page",
    pages: [queuePage([LIVE], "page-2"), queuePage([TRANSIENT])],
    expectedCursors: [undefined, "page-2"],
  },
]) {
  void test(`the canceller discards live heads collected before a transient entry on ${name}`, () => {
    const cursors: (string | undefined)[] = [];
    const restCalls: string[] = [];
    const logs: string[] = [];
    const plan = runCancelObsoleteMergeGroups(
      {
        GITHUB_EVENT_NAME: "merge_group",
        GITHUB_EVENT_PATH: "event.json",
        GITHUB_REPOSITORY: "example/project",
        GITHUB_RUN_ID: "123",
        GITHUB_SHA: "b".repeat(40),
        WORKFLOW_FILES: "validate.yml",
      },
      {
        readFile: () => JSON.stringify({ merge_group: { base_ref: "refs/heads/main" } }),
        nowMs: () => NOW,
        ghGraphql: (_query, { after }) => {
          cursors.push(after);
          return pages[cursors.length - 1];
        },
        ghRest: (method) => {
          restCalls.push(method);
          return { workflow_runs: [], total_count: 0 };
        },
        log: (line) => logs.push(line),
      },
    );
    assert.deepEqual(cursors, expectedCursors);
    assert.equal(plan.failedClosed, false);
    assert.deepEqual(plan.cancelIds, []);
    assert.deepEqual(restCalls, []);
    assert.match(logs.join("\n"), /^::warning::.*missing headCommit.*skipped cancellation/mu);
  });
}
