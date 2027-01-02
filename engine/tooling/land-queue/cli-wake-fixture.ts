import assert from "node:assert/strict";

import { runCli, type CliDeps } from "./cli.ts";
import { createGitHub } from "./github.ts";
import type { QueueWal } from "./state.ts";
import type { PullSnapshot } from "./types.ts";
import { restStubs } from "./wait-fixture.ts";

export const TOKEN = "ghs_secret_token";
export const HEAD = "a".repeat(40);
export const RETRY = "gh workflow run land-queue.yml --repo o/r --ref main";
export const POSTED = "POST /repos/o/r/actions/workflows/land-queue.yml/dispatches";

export const pull = (
  number: number,
  labels: string[] = [],
  over: Partial<PullSnapshot> = {},
): PullSnapshot => ({
  number,
  title: "t",
  body: "",
  state: "OPEN",
  isDraft: false,
  isFork: false,
  headSha: HEAD,
  headRef: `branch-${number}`,
  baseRef: "main",
  labels,
  unresolvedThreadCount: 0,
  requeueCount: 0,
  queuedAt: 1,
  ...over,
});

export type Setup = Partial<{
  env: Readonly<Record<string, string | undefined>>;
  onWake: () => void;
  statuses: string[];
  timerWaiting: boolean;
  fail: "GET" | "POST";
  pulls: PullSnapshot[];
  wal: QueueWal | null | undefined;
}>;

type QueueFixture = {
  run: (...argv: string[]) => Promise<number>;
  requests: string[];
  lines: string[];
  bodies: unknown[];
  posts: () => number;
  listed: () => number;
};

export function queue({
  statuses = [],
  timerWaiting = false,
  fail,
  pulls = [pull(5)],
  wal,
  env,
  onWake,
}: Setup = {}): QueueFixture {
  const requests: string[] = [];
  const lines: string[] = [];
  const bodies: unknown[] = [];
  const runs = statuses.map((status) => ({ status, display_title: "ao-land-queue 42-1" }));
  if (timerWaiting)
    runs.unshift({ status: "waiting", display_title: "ao-land-queue-backoff w42-1" });
  const actions = createGitHub({
    repo: "o/r",
    token: TOKEN,
    retryBudgetMs: 0,
    transport: (url, init) => {
      const { pathname, search } = new URL(url);
      requests.push(`${init.method} ${pathname}${search}`);
      if (init.method === fail)
        return Promise.resolve(new Response(`denied ${TOKEN}`, { status: 403 }));
      if (init.method === "GET") {
        if (/\/actions\/runs\/\d+\/jobs$/u.test(pathname))
          return Promise.resolve(
            Response.json({
              total_count: 1,
              jobs: [
                {
                  id: 1,
                  name: "typescript / check",
                  status: "in_progress",
                  conclusion: null,
                  started_at: "2026-01-01T00:00:00Z",
                  completed_at: null,
                },
              ],
            }),
          );
        const runMatch = /\/actions\/runs\/(\d+)$/u.exec(pathname);
        if (runMatch)
          return Promise.resolve(
            Response.json({ id: Number(runMatch[1]), status: "in_progress", conclusion: null }),
          );
        return Promise.resolve(new Response(JSON.stringify({ workflow_runs: runs })));
      }
      if (/\/actions\/runs\/\d+\/cancel$/u.test(pathname))
        return Promise.resolve(new Response(null, { status: 202 }));
      onWake?.();
      bodies.push(JSON.parse(init.body as string));
      runs.push({ status: "queued", display_title: "ao-land-queue 43-1" });
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  });
  let listed = 0;
  const done = () => Promise.resolve(null);
  const github: CliDeps["github"] = {
    ...restStubs,
    pullStatusRest: () => assert.fail("unexpected status read"),
    failureCommentsRest: () => assert.fail("unexpected failure comment read"),
    postStatus: () => Promise.resolve(null),
    pullRest: (n) =>
      Promise.resolve({ ...(pulls.find((p) => p.number === n) ?? pull(n)), baseSha: HEAD }),
    unresolvedThreadCount: () => Promise.resolve(0),
    queuedAtRest: () => Promise.resolve(1),
    openPullsRest: () => {
      listed += 1;
      return Promise.resolve(pulls);
    },
    setBody: done,
    addLabel: done,
    removeLabel: done,
    findActiveBatchRuns: (file, ref, match) => actions.findActiveBatchRuns(file, ref, match),
    wakeWorkflow: (file, ref, options) => actions.wakeWorkflow(file, ref, options),
    workflowRunRest: (id) => actions.workflowRunRest(id),
    runJobsRest: (id, everyAttempt) => actions.runJobsRest(id, everyAttempt),
    runJobsCompleteRest: (id) => actions.runJobsCompleteRest(id),
    cancelRun: (id) => actions.cancelRun(id),
  };
  const readState = () => wal ?? null;
  const deps = {
    env: env ?? {},
    runCheck: () => "b".repeat(40),
    github,
    repo: "o/r",
    readState,
    out: (line: string) => void lines.push(line),
  };
  return {
    run: (...argv: string[]) => runCli(argv, deps),
    requests,
    lines,
    bodies,
    posts: () => requests.filter((request) => request === POSTED).length,
    listed: () => listed,
  };
}

export const enqueue = ["enqueue", "5", "--head", HEAD];
