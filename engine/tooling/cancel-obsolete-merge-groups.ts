import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const DEFAULT_GRACE_MS = 120_000;

const SHA_RE = /^[0-9a-f]{40}$/u;
const POS_INT_RE = /^[1-9]\d*$/u;
const WORKFLOW_FILE_RE = /^[A-Za-z0-9._-]+\.ya?ml$/u;
const SEGMENT_RE = /^[\w.-]+$/u;
const ACTIVE_STATUSES = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);

export type QueueSnapshot =
  | {
      readonly status: "ok";
      readonly readStartedAtMs: number;
      readonly baseBranch: string;
      readonly complete: boolean;
      readonly totalCount: number;
      readonly headShas: readonly string[];
    }
  | { readonly status: "error"; readonly reason: string };

export type MergeGroupRun = {
  readonly id: number;
  readonly event: string;
  readonly status: string;
  readonly headSha: string;
  readonly headBranch: string;
  readonly createdAtMs: number;
  readonly runStartedAtMs?: number;
};

export type CancelPlan = {
  readonly cancelIds: readonly number[];
  readonly reason: string;
};

export type CancelContext = {
  readonly owner: string;
  readonly repo: string;
  readonly baseBranch: string;
  readonly workflowFile: string;
  readonly ownRunId: number;
  readonly ownHeadSha: string;
};

export type CancelDeps = {
  readonly readFile: (path: string) => string;
  readonly nowMs: () => number;
  readonly ghGraphql: (query: string, vars: Readonly<Record<string, string>>) => unknown;
  readonly ghRest: (method: "GET" | "POST", path: string) => unknown;
  readonly log: (line: string) => void;
};

const rec = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const posInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

const nonEmptyStr = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const sha40 = (value: unknown): string | undefined =>
  typeof value === "string" && SHA_RE.test(value) ? value : undefined;

const parseIsoMs = (value: unknown): number | undefined => {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
};

const emptyPlan = (reason: string): CancelPlan => ({ cancelIds: [], reason });

function validateLiveQueue(queue: QueueSnapshot, ownHeadSha: string): ReadonlySet<string> | string {
  if (queue.status !== "ok") return `queue read failed: ${queue.reason}`;
  if (!queue.complete) return "queue snapshot incomplete";
  if (
    !Number.isSafeInteger(queue.totalCount) ||
    queue.totalCount <= 0 ||
    queue.headShas.length === 0
  ) {
    return "queue empty or no head commits";
  }
  if (!Number.isFinite(queue.readStartedAtMs) || queue.readStartedAtMs <= 0) {
    return "invalid queue read timestamp";
  }
  if (queue.baseBranch.length === 0) return "missing base branch";
  const liveShas = new Set<string>();
  for (const rawSha of queue.headShas) {
    const valid = sha40(rawSha);
    if (valid === undefined) return "malformed head commit sha in queue";
    liveShas.add(valid);
  }
  // Act only while this run's own head is in the live queue (also verifies schema match).
  if (!liveShas.has(ownHeadSha)) return "own head not in live queue";
  return liveShas;
}

function shouldCancelRun(
  run: MergeGroupRun,
  liveShas: ReadonlySet<string>,
  branchPrefix: string,
  ownRunId: number,
  ownHeadSha: string,
  readStartedAtMs: number,
  graceMs: number,
): boolean {
  if (run.event !== "merge_group" || !ACTIVE_STATUSES.has(run.status)) return false;
  if (posInt(run.id) === undefined || run.id === ownRunId) return false;
  const headSha = sha40(run.headSha);
  if (headSha === undefined || headSha === ownHeadSha || liveShas.has(headSha)) return false;
  if (!run.headBranch.startsWith(branchPrefix)) return false;
  if (!Number.isFinite(run.createdAtMs) || run.createdAtMs <= 0) return false;
  const startedMs = run.runStartedAtMs;
  if (startedMs !== undefined && (!Number.isFinite(startedMs) || startedMs <= 0)) return false;
  const runRefMs =
    startedMs !== undefined && startedMs > run.createdAtMs ? startedMs : run.createdAtMs;
  // Require the queue snapshot to start at least graceMs after the run started.
  return readStartedAtMs - runRefMs >= graceMs;
}

export function planObsoleteMergeGroupCancellations(params: {
  readonly queue: QueueSnapshot;
  readonly runs: readonly MergeGroupRun[];
  readonly ownRunId: number;
  readonly ownHeadSha: string;
  readonly graceMs?: number;
}): CancelPlan {
  const { queue, runs, ownRunId, ownHeadSha, graceMs = DEFAULT_GRACE_MS } = params;
  if (posInt(ownRunId) === undefined) return emptyPlan("invalid own run id");
  const validOwnSha = sha40(ownHeadSha);
  if (validOwnSha === undefined) return emptyPlan("invalid own head sha");
  if (!Number.isFinite(graceMs) || graceMs < 0) return emptyPlan("invalid grace period");

  const liveShas = validateLiveQueue(queue, validOwnSha);
  if (typeof liveShas === "string" || queue.status !== "ok") {
    return emptyPlan(
      typeof liveShas === "string"
        ? liveShas
        : queue.status !== "ok"
          ? queue.reason
          : "invalid queue",
    );
  }
  const branchPrefix = `gh-readonly-queue/${queue.baseBranch}/`;
  const ids = new Set<number>();
  for (const run of runs) {
    if (
      shouldCancelRun(
        run,
        liveShas,
        branchPrefix,
        ownRunId,
        validOwnSha,
        queue.readStartedAtMs,
        graceMs,
      )
    ) {
      ids.add(run.id);
    }
  }
  const cancelIds = [...ids].sort((a, b) => a - b);
  return {
    cancelIds,
    reason:
      cancelIds.length > 0 ? `cancel ${cancelIds.length} obsolete run(s)` : "nothing to cancel",
  };
}

function extractHeadShas(nodes: readonly unknown[]): string[] | string {
  const headShas: string[] = [];
  for (const rawNode of nodes) {
    const node = rec(rawNode);
    if (node === undefined) return "malformed queue entry node";
    const headCommit = node.headCommit;
    if (headCommit === null || headCommit === undefined) {
      if (node.state !== "QUEUED") return "missing headCommit outside QUEUED state";
      continue;
    }
    const oid = sha40(rec(headCommit)?.oid);
    if (oid === undefined) return "malformed headCommit.oid";
    headShas.push(oid);
  }
  return headShas;
}

export function parseQueueResponse(
  raw: unknown,
  baseBranch: string,
  readStartedAtMs: number,
): QueueSnapshot {
  const root = rec(raw);
  if (root === undefined) return { status: "error", reason: "non-object graphql response" };
  if (Array.isArray(root.errors) && root.errors.length > 0) {
    return { status: "error", reason: "graphql errors returned" };
  }
  const entries = rec(rec(rec(rec(root.data)?.repository)?.mergeQueue)?.entries);
  if (entries === undefined) return { status: "error", reason: "missing mergeQueue.entries" };
  const { totalCount, nodes } = entries;
  const hasNextPage = rec(entries.pageInfo)?.hasNextPage;
  if (
    typeof totalCount !== "number" ||
    !Number.isSafeInteger(totalCount) ||
    totalCount < 0 ||
    typeof hasNextPage !== "boolean" ||
    !Array.isArray(nodes)
  ) {
    return { status: "error", reason: "malformed mergeQueue.entries payload" };
  }
  const headShas = extractHeadShas(nodes);
  if (typeof headShas === "string") return { status: "error", reason: headShas };
  return {
    status: "ok",
    readStartedAtMs,
    baseBranch,
    complete: !hasNextPage && nodes.length === totalCount,
    totalCount,
    headShas,
  };
}

export function parseWorkflowRunsResponse(raw: unknown): MergeGroupRun[] | undefined {
  const list = rec(raw)?.workflow_runs;
  if (!Array.isArray(list)) return undefined;
  const runs: MergeGroupRun[] = [];
  for (const rawRun of list) {
    const item = rec(rawRun);
    if (item === undefined) continue;
    const id = posInt(item.id);
    const event = nonEmptyStr(item.event);
    const status = nonEmptyStr(item.status);
    const headSha = sha40(item.head_sha);
    const headBranch = nonEmptyStr(item.head_branch);
    const createdAtMs = parseIsoMs(item.created_at);
    if (
      id === undefined ||
      event === undefined ||
      status === undefined ||
      headSha === undefined ||
      headBranch === undefined ||
      createdAtMs === undefined
    ) {
      continue;
    }
    const runStartedAtMs = parseIsoMs(item.run_started_at);
    runs.push(
      runStartedAtMs === undefined
        ? { id, event, status, headSha, headBranch, createdAtMs }
        : { id, event, status, headSha, headBranch, createdAtMs, runStartedAtMs },
    );
  }
  return runs;
}

function parseBaseBranch(
  eventPath: string,
  readFile: (path: string) => string,
): string | undefined {
  const baseRef = nonEmptyStr(
    rec(rec(JSON.parse(readFile(eventPath)) as unknown)?.merge_group)?.base_ref,
  );
  if (baseRef === undefined || !baseRef.startsWith("refs/heads/")) return undefined;
  const branch = baseRef.slice("refs/heads/".length);
  return branch.length > 0 ? branch : undefined;
}

export function parseContext(
  env: Readonly<Record<string, string | undefined>>,
  readFile: (path: string) => string,
): CancelContext | string {
  if (env.GITHUB_EVENT_NAME !== "merge_group") return "not a merge_group event";
  const [owner, repo, extra] = nonEmptyStr(env.GITHUB_REPOSITORY)?.split("/") ?? [];
  if (
    owner === undefined ||
    repo === undefined ||
    extra !== undefined ||
    !SEGMENT_RE.test(owner) ||
    !SEGMENT_RE.test(repo)
  )
    return "invalid GITHUB_REPOSITORY";
  const workflowFile = nonEmptyStr(env.WORKFLOW_FILE);
  if (workflowFile === undefined || !WORKFLOW_FILE_RE.test(workflowFile)) {
    return "invalid WORKFLOW_FILE";
  }
  const runIdRaw = nonEmptyStr(env.GITHUB_RUN_ID);
  const ownRunId =
    runIdRaw !== undefined && POS_INT_RE.test(runIdRaw) ? posInt(Number(runIdRaw)) : undefined;
  const ownHeadSha = sha40(env.GITHUB_SHA);
  const eventPath = nonEmptyStr(env.GITHUB_EVENT_PATH);
  if (ownRunId === undefined || ownHeadSha === undefined || eventPath === undefined) {
    return "invalid run id, head sha, or event path";
  }
  const baseBranch = parseBaseBranch(eventPath, readFile);
  if (baseBranch === undefined) return "invalid merge_group.base_ref";
  return { owner, repo, baseBranch, workflowFile, ownRunId, ownHeadSha };
}

const MERGE_QUEUE_QUERY = `query($owner: String!, $repo: String!, $branch: String!) {
  repository(owner: $owner, name: $repo) {
    mergeQueue(branch: $branch) {
      entries(first: 100) {
        totalCount
        pageInfo { hasNextPage }
        nodes {
          state
          headCommit { oid }
        }
      }
    }
  }
}`;

export function runCancelObsoleteMergeGroups(
  env: Readonly<Record<string, string | undefined>>,
  deps: CancelDeps,
  graceMs = DEFAULT_GRACE_MS,
): CancelPlan {
  let ctx: CancelContext | string;
  try {
    ctx = parseContext(env, deps.readFile);
  } catch {
    return emptyPlan("failed to parse event payload");
  }
  if (typeof ctx === "string") return emptyPlan(ctx);

  const readStartedAtMs = deps.nowMs();
  let queue: QueueSnapshot;
  try {
    const rawQueue = deps.ghGraphql(MERGE_QUEUE_QUERY, {
      owner: ctx.owner,
      repo: ctx.repo,
      branch: ctx.baseBranch,
    });
    queue = parseQueueResponse(rawQueue, ctx.baseBranch, readStartedAtMs);
  } catch {
    queue = { status: "error", reason: "gh graphql call failed" };
  }
  if (queue.status !== "ok") return emptyPlan(`queue read failed: ${queue.reason}`);

  let runs: MergeGroupRun[] | undefined;
  try {
    const rawRuns = deps.ghRest(
      "GET",
      `repos/${ctx.owner}/${ctx.repo}/actions/workflows/${ctx.workflowFile}/runs?event=merge_group&per_page=100`,
    );
    runs = parseWorkflowRunsResponse(rawRuns);
  } catch {
    return emptyPlan("workflow runs read failed");
  }
  if (runs === undefined) return emptyPlan("malformed workflow runs response");

  const plan = planObsoleteMergeGroupCancellations({
    queue,
    runs,
    ownRunId: ctx.ownRunId,
    ownHeadSha: ctx.ownHeadSha,
    graceMs,
  });
  for (const id of plan.cancelIds) {
    try {
      deps.ghRest("POST", `repos/${ctx.owner}/${ctx.repo}/actions/runs/${id}/cancel`);
      deps.log(`Cancelled obsolete merge-group run ${id}`);
    } catch {
      deps.log(`::notice::Could not cancel run ${id}`);
    }
  }
  return plan;
}

const execGh = (args: readonly string[]): string =>
  execFileSync("gh", args, {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

if (import.meta.main) {
  const plan = runCancelObsoleteMergeGroups(process.env, {
    readFile: (path) => readFileSync(path, "utf8"),
    nowMs: () => Date.now(),
    ghGraphql: (query, vars) => {
      const args = ["api", "graphql", "-f", `query=${query}`];
      for (const [key, value] of Object.entries(vars)) args.push("-f", `${key}=${value}`);
      return JSON.parse(execGh(args)) as unknown;
    },
    ghRest: (method, path) => {
      const out = execGh(["api", "-X", method, path]);
      return out.trim().length > 0 ? (JSON.parse(out) as unknown) : {};
    },
    log: (line) => console.log(line),
  });
  console.log(
    `cancel-obsolete-merge-groups: cancelled=${plan.cancelIds.length} reason="${plan.reason}"`,
  );
}
