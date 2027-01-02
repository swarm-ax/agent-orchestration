import assert from "node:assert/strict";

import { runCli } from "./cli.ts";
import { createGitHub } from "./github.ts";
import type { ActiveWal, ProbeSlot, QueueWal } from "./state.ts";

export const TOKEN = "ghs_secret_token";
const HEAD = "a".repeat(40);
export const OTHER = "b".repeat(40);
export const CREATED = "2026-01-02T00:00:00Z";
export const NOW = Date.parse("2026-01-02T00:05:00Z");

type Json = Record<string, unknown>;

export const pull = (number: number, labels: string[] = [], over: Json = {}): Json => ({
  number,
  title: `PR ${number}`,
  body: `<!-- ao-land-head: ${HEAD} -->`,
  state: "open",
  draft: false,
  head: { sha: HEAD, ref: `branch-${number}`, repo: { full_name: "o/r" } },
  base: { ref: "main", sha: OTHER },
  labels: labels.map((name) => ({ name })),
  ...over,
});

export const member = (number: number, headSha = HEAD): ActiveWal["pulls"][number] => ({
  number,
  headSha,
  originalBase: "main",
  retargeted: false,
});

export const activeWal = (
  batchId: string,
  pulls: ActiveWal["pulls"],
  over: Partial<ActiveWal> = {},
): ActiveWal => ({
  version: 1,
  batchId,
  baseSha: OTHER,
  candidateSha: HEAD,
  tempBranch: `land/batch-${batchId}`,
  pulls,
  attempt: 1,
  infraRetries: 0,
  validationRunId: 53275217022,
  requeueCounts: {},
  updatedAt: NOW - 60_000,
  ...over,
});

export const probeSlot = (
  lane: 0 | 1,
  batchId: string,
  runId: number,
  pulls: ProbeSlot["pulls"],
  over: Partial<ProbeSlot> = {},
): ProbeSlot => ({
  lane,
  batchId,
  baseSha: OTHER,
  candidateSha: HEAD,
  tempBranch: `land/batch-${batchId}`,
  pulls,
  attempt: 1,
  infraRetries: 0,
  validationRunId: runId,
  ...over,
});

type Job = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
};

type JobsPage = { total_count: number; jobs: Job[] };

export const job = (
  id: number,
  name: string,
  status = "in_progress",
  conclusion: string | null = null,
): Job => ({
  id,
  name,
  status,
  conclusion,
  started_at: CREATED,
  completed_at: status === "completed" ? CREATED : null,
});

type RunInfo = {
  id: number;
  status: string;
  conclusion: string | null;
  display_title?: string;
  created_at?: string;
  head_sha?: string;
};

type Setup = {
  pulls?: Json[];
  wal?: QueueWal | null;
  readState?: (() => QueueWal | null) | undefined;
  runs?: Record<number, RunInfo | Response>;
  jobs?: Record<number, Job[] | JobsPage | ((page: number) => JobsPage | Response) | Response>;
  workflowRuns?: RunInfo[];
  cancelStatus?: Record<number, number>;
  failOpenPulls?: boolean;
  now?: number;
};

type WithdrawHarness = {
  reads: string[];
  writes: string[];
  lines: string[];
  run: (...argv: string[]) => Promise<number>;
};

function respondJobs(
  answer: NonNullable<Setup["jobs"]>[number] | undefined,
  page: number,
): Response {
  const resolved = typeof answer === "function" ? answer(page) : answer;
  if (resolved instanceof Response) return resolved;
  if (Array.isArray(resolved))
    return Response.json({ total_count: resolved.length, jobs: resolved });
  if (resolved !== undefined) return Response.json(resolved);
  const fallback = [job(1, "plan", "completed", "success"), job(2, "typescript / check")];
  return Response.json({ total_count: fallback.length, jobs: fallback });
}

export function harness(setup: Setup = {}): WithdrawHarness {
  const pulls = structuredClone(setup.pulls ?? []);
  const reads: string[] = [];
  const writes: string[] = [];
  const lines: string[] = [];
  const workflowRuns = structuredClone(setup.workflowRuns ?? []);
  const runs = setup.runs ?? {};
  const jobs = setup.jobs ?? {};
  const cancelStatus = setup.cancelStatus ?? {};

  const handleWrite = (method: string, path: string): Response => {
    const deleteLabel = /^issues\/(\d+)\/labels\/(.+)$/u.exec(path);
    if (method === "DELETE" && deleteLabel) {
      const target = decodeURIComponent(deleteLabel[2] ?? "").toLowerCase();
      const found = pulls.find((item) => item["number"] === Number(deleteLabel[1]));
      if (found) {
        const current = found["labels"] as { name: string }[];
        found["labels"] = current.filter((label) => label.name.toLowerCase() !== target);
      }
      return new Response(null, { status: 204 });
    }
    const cancel = /^actions\/runs\/(\d+)\/cancel$/u.exec(path);
    if (method === "POST" && cancel) {
      const status = cancelStatus[Number(cancel[1])] ?? 202;
      return new Response(status === 202 ? null : "conflict", { status });
    }
    if (method === "POST" && path === "actions/workflows/land-queue.yml/dispatches") {
      workflowRuns.push({
        id: 99999,
        status: "queued",
        conclusion: null,
        display_title: "ao-land-queue 99999-1",
        created_at: CREATED,
        head_sha: OTHER,
      });
      return new Response(null, { status: 204 });
    }
    return assert.fail(`unexpected write: ${method} ${path}`);
  };

  const handleRead = (path: string): Response => {
    const singlePull = /^pulls\/(\d+)$/u.exec(path);
    if (singlePull) {
      const n = Number(singlePull[1]);
      return Response.json(pulls.find((item) => item["number"] === n) ?? pull(n));
    }
    if (path.startsWith("pulls?state=open&")) {
      if (setup.failOpenPulls === true) return new Response("boom", { status: 502 });
      return Response.json(pulls.filter((item) => item["state"] === "open"));
    }
    if (path.startsWith("actions/workflows/land-queue.yml/runs?"))
      return Response.json({ workflow_runs: workflowRuns });
    const runJobs = /^actions\/runs\/(\d+)\/jobs\?(.*)$/u.exec(path);
    if (runJobs) {
      const page = Number(new URLSearchParams(runJobs[2] ?? "").get("page") ?? "1");
      return respondJobs(jobs[Number(runJobs[1])], page);
    }
    const runInfo = /^actions\/runs\/(\d+)$/u.exec(path);
    if (runInfo) {
      const id = Number(runInfo[1]);
      const answer = runs[id];
      if (answer instanceof Response) return answer;
      return Response.json(answer ?? { id, status: "in_progress", conclusion: null });
    }
    return assert.fail(`unexpected read: GET ${path}`);
  };

  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    retryBudgetMs: 0,
    now: () => setup.now ?? NOW,
    transport: (url, init) => {
      const method = init.method ?? "GET";
      const { pathname, search } = new URL(url);
      const path = pathname.replace("/repos/o/r/", "") + search;
      (method === "GET" ? reads : writes).push(`${method} ${path}`);
      return Promise.resolve(method === "GET" ? handleRead(path) : handleWrite(method, path));
    },
  });

  const readState =
    "readState" in setup ? setup.readState : () => ("wal" in setup ? (setup.wal ?? null) : null);

  return {
    reads,
    writes,
    lines,
    run: (...argv: string[]): Promise<number> =>
      runCli(argv, {
        env: {},
        repo: "o/r",
        github,
        readState,
        now: () => setup.now ?? NOW,
        out: (line) => void lines.push(line),
      }),
  };
}
