import assert from "node:assert/strict";

import { formatFailureSummary } from "./classify.ts";
import { runCli } from "./cli.ts";
import { createGitHub, type GitHub } from "./github.ts";
import { DEFAULT_REQUIRED_PR_CHECKS } from "./pr-checks.ts";
import type { CheckRunSnapshot } from "./rest-reads.ts";

export const HEAD = "a".repeat(40);
export const QUEUED = "2026-01-01T00:00:00Z";
export const REQUEUED = "2026-01-02T00:00:00Z";
export const FAILED = "2026-01-03T00:00:00Z";
export const OLD = "b".repeat(40);
export const MERGE = "c".repeat(40);
export const JOB = "https://example.com/jobs/1";
export const COMMENTS = "/issues/5/comments?per_page=100&page=1";
export const events = (pr = 5): string => `/issues/${pr}/events?per_page=100&page=1`;
export const queued = (created_at = QUEUED): object => ({
  event: "labeled",
  label: { name: "Land" },
  created_at,
});
export const pull = (number: number, over: Record<string, unknown> = {}): object => ({
  number,
  title: "A change",
  state: "open",
  draft: false,
  head: { sha: HEAD, ref: "feature", repo: { full_name: "o/r" } },
  base: { ref: "main" },
  labels: [{ name: "Land-Urgent" }],
  merged: false,
  ...over,
});
export const merged = { state: "closed", merged: true, merge_commit_sha: MERGE };
export const unqueued = { labels: [] };
type BotComment = { body: string; created_at: string; user: { type: string } };
export const bot = (body: string, created_at = FAILED): BotComment => ({
  body,
  created_at,
  user: { type: "Bot" },
});
export const failure = (
  pr = 5,
  headSha = HEAD,
  reason = "conflict",
  time = FAILED,
  requestId = "batch-1",
): BotComment =>
  bot(
    formatFailureSummary({
      pr,
      headSha,
      requestId,
      jobUrl: JOB,
      lines: [`Removed from the land queue: ${reason}`, "Conflicting file"],
    }).body,
    time,
  );

type WaitFixture = {
  run: (...args: string[]) => Promise<number>;
  lines: string[];
  sleeps: number[];
  reads: [string, string | null][];
  github: GitHub;
};

const passingCheckRuns = (): Promise<CheckRunSnapshot[]> =>
  Promise.resolve(
    DEFAULT_REQUIRED_PR_CHECKS.map((name, index) => ({
      id: index + 1,
      name,
      status: "completed",
      conclusion: "success",
      completedAt: null,
      htmlUrl: null,
    })),
  );

export const restStubs = {
  checkRunsRest: passingCheckRuns,
  overlapPulls: (number: number, headSha: string): ReturnType<GitHub["overlapPulls"]> =>
    Promise.resolve([
      {
        number,
        headSha,
        state: "OPEN",
        isFork: false,
        headRef: "feature",
        baseRef: "main",
        baseSha: OLD,
        changedFiles: 0,
        labels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: "" } },
        files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: "" } },
      },
    ]),
  findActiveBatchRuns: (): never => assert.fail("unexpected batch run search"),
  workflowRunRest: (): never => assert.fail("unexpected workflow run read"),
  workflowRunsRest: (): never => assert.fail("unexpected workflow run read"),
  runJobsRest: (): never => assert.fail("unexpected job read"),
  runJobsCompleteRest: (): never => assert.fail("unexpected job read"),
  cancelRun: (): never => assert.fail("unexpected run cancel"),
  mergedPullsSinceRest: (): never => assert.fail("unexpected merged pull read"),
};

export function setup(
  answer: (path: string, etag: string | null, now: number, init: RequestInit) => unknown,
): WaitFixture {
  const lines: string[] = [];
  const sleeps: number[] = [];
  const reads: [string, string | null][] = [];
  let now = 0;
  let deadline = Infinity;
  const sleep = (ms: number) => {
    sleeps.push(ms);
    now += ms;
    return Promise.resolve();
  };
  const github = createGitHub({
    repo: "o/r",
    token: "test-token",
    sleep,
    now: () => now,
    transport: (url, init) => {
      init.signal?.throwIfAborted();
      assert.ok(now < deadline, "transport invoked with an expired wait deadline");
      assert.equal(init.method, "GET");
      const { pathname, search } = new URL(url);
      const path = pathname.replace(/^\/repos\/o\/r/u, "") + search;
      const etag = new Headers(init.headers).get("If-None-Match");
      reads.push([path, etag]);
      const result = answer(path, etag, now, init);
      return Promise.resolve(result).then((data) =>
        data instanceof Response ? data : Response.json(data),
      );
    },
  });
  const run = (...args: string[]) =>
    runCli(["wait", ...args], {
      env: {},
      repo: "o/r",
      github: {
        ...github,
        pullStatusRest: (pr, window) => {
          deadline = window?.deadline ?? Infinity;
          return github.pullStatusRest(pr, window);
        },
      },
      out: (line) => void lines.push(line),
      sleep,
      now: () => now,
    });
  return { run, lines, sleeps, reads, github };
}
