import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../cancel-obsolete-merge-groups.ts", import.meta.url));
const LIVE_SHA = "a".repeat(40);
const REST_RUNS = {
  total_count: 2,
  workflow_runs: [
    { id: 1, head_sha: LIVE_SHA },
    { id: 2, head_sha: "b".repeat(40) },
  ].map((run) => ({
    ...run,
    event: "merge_group",
    status: "in_progress",
    head_branch: "gh-readonly-queue/main/pr-1",
    path: ".github/workflows/validate.yml",
    created_at: "2020-01-01T00:00:00Z",
  })),
};

const CASES = [
  {
    name: "queued with a head",
    node: { state: "QUEUED", headCommit: { oid: LIVE_SHA } },
    exit: 0,
    cancel: true,
  },
  {
    name: "building with a null head",
    node: { state: "AWAITING_CHECKS", headCommit: null },
    exit: 0,
    warn: true,
  },
  { name: "locked with an omitted head", node: { state: "LOCKED" }, exit: 0, warn: true },
  {
    name: "unknown state with a null head",
    node: { state: "FUTURE_STATE", headCommit: null },
    exit: 1,
  },
  { name: "null state with a null head", node: { state: null, headCommit: null }, exit: 1 },
  { name: "omitted state with a null head", node: { headCommit: null }, exit: 1 },
  { name: "unknown node shape", node: null, exit: 1 },
  {
    name: "known state with a malformed head",
    node: { state: "AWAITING_CHECKS", headCommit: { oid: "bad" } },
    exit: 1,
  },
  ...[
    { name: "no oid", headCommit: {} },
    { name: "an empty oid", headCommit: { oid: "" } },
    { name: "a null oid", headCommit: { oid: null } },
    { name: "a string head", headCommit: "" },
  ].map(({ name, headCommit }) => ({
    name: `known state with ${name}`,
    node: { state: "AWAITING_CHECKS", headCommit },
    exit: 1,
  })),
] as const;

for (const row of CASES) {
  void test(`canceller CLI handles ${row.name}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-cancel-queue-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const eventFile = join(dir, "event.json");
    const restLog = join(dir, "rest.log");
    writeFileSync(eventFile, JSON.stringify({ merge_group: { base_ref: "refs/heads/main" } }));
    writeFileSync(restLog, "");
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/sh
if [ "$2" = graphql ]; then
  printf '%s\n' "$QUEUE_RESPONSE"
else
  printf '%s %s\n' "$3" "$4" >> "$REST_LOG"
  case "$3 $4" in
    GET*status=in_progress*) printf '%s\n' "$REST_RUNS" ;;
    GET*) printf '%s\n' '{"total_count":0,"workflow_runs":[]}' ;;
    POST*) printf '%s\n' '{}' ;;
  esac
fi
`,
      { mode: 0o755 },
    );
    const result = spawnSync(process.execPath, [SCRIPT], {
      encoding: "utf8",
      env: {
        PATH: dir,
        GITHUB_EVENT_NAME: "merge_group",
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_REPOSITORY: "example/project",
        GITHUB_RUN_ID: "123",
        GITHUB_SHA: "c".repeat(40),
        WORKFLOW_FILES: "validate.yml",
        QUEUE_RESPONSE: JSON.stringify({
          data: {
            repository: {
              mergeQueue: {
                entries: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: false },
                  nodes: [row.node],
                },
              },
            },
          },
        }),
        REST_LOG: restLog,
        REST_RUNS: JSON.stringify(REST_RUNS),
      },
    });
    const rest = readFileSync(restLog, "utf8");
    assert.equal(result.status, row.exit, result.stderr);
    if ("cancel" in row) {
      assert.deepEqual(
        rest.split("\n").filter((line) => line.startsWith("POST ")),
        ["POST repos/example/project/actions/runs/2/cancel"],
      );
    } else {
      assert.equal(rest, "");
    }
    if ("warn" in row) assert.match(result.stdout, /^::warning::.*missing headCommit/mu);
    if (row.exit === 1) assert.match(result.stderr, /failed closed: queue read failed/u);
  });
}
