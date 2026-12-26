import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const DEFAULT_GRACE_MS = 20_000;
export const GRACE_MS_ENV = "CANCEL_OBSOLETE_GRACE_MS";

const QUERIED_STATUSES = ["queued", "in_progress", "waiting", "pending", "requested"] as const;
const ACTIVE_STATUSES = new Set<string>([
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
]);
const MAX_PAGES = 20;
const MAX_QUEUE_RETRIES = 2;
const QUEUE_RETRY_DELAY_MS = 1_500;
const TOTAL_COUNT_CHANGED_REASON = "queue totalCount changed during pagination";
const NON_QUEUED_ENTRY_STATES: ReadonlySet<unknown> = new Set([
  "AWAITING_CHECKS",
  "LOCKED",
  "MERGEABLE",
  "UNMERGEABLE",
]);
const SHA_RE = /^[0-9a-f]{40}$/u;
const POS_INT_RE = /^[1-9]\d*$/u;
const NON_NEG_INT_RE = /^(?:0|[1-9]\d*)$/u;
const WORKFLOW_FILE_RE = /^[A-Za-z0-9._-]+\.ya?ml$/u;
const SEGMENT_RE = /^[\w.-]+$/u;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const SUPPORTED_EVENTS = new Set(["merge_group", "push", "workflow_run"]);

type QueueReadError = {
  readonly status: "error";
  readonly reason: string;
  readonly transient?: boolean;
};

export type QueueSnapshot =
  | {
      readonly status: "ok";
      readonly readStartedAtMs: number;
      readonly baseBranch: string;
      readonly complete: boolean;
      readonly totalCount: number;
      readonly headShas: readonly string[];
    }
  | QueueReadError;

type QueuePage =
  | {
      readonly status: "ok";
      readonly totalCount: number;
      readonly hasNextPage: boolean;
      readonly endCursor: string | undefined;
      readonly nodeCount: number;
      readonly headShas: readonly string[];
    }
  | QueueReadError;

export type MergeGroupRun = {
  readonly id: number;
  readonly event: string;
  readonly status: string;
  readonly headSha: string;
  readonly headBranch: string;
  readonly path?: string;
  readonly createdAtMs: number;
  readonly runStartedAtMs?: number;
  readonly runAttempt?: number;
};

export type CancelPlan = {
  readonly cancelIds: readonly number[];
  readonly reason: string;
  readonly failedClosed: boolean;
};

export type CancelContext = {
  readonly eventName: string;
  readonly owner: string;
  readonly repo: string;
  readonly baseBranch: string;
  readonly workflowFiles: readonly string[];
  readonly ownRunId: number;
  readonly ownHeadSha: string;
};

export type CancelDeps = {
  readonly readFile: (path: string) => string;
  readonly nowMs: () => number;
  readonly sleep?: (ms: number) => void;
  readonly ghGraphql: (query: string, vars: Readonly<Record<string, string>>) => unknown;
  readonly ghRest: (method: "GET" | "POST", path: string) => unknown;
  readonly log: (line: string) => void;
};

type Dict = Record<string, unknown>;
const rec = (v: unknown): Dict | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Dict) : undefined;
const nonNegInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const posInt = (v: unknown): number | undefined => {
  const n = nonNegInt(v);
  return n !== undefined && n > 0 ? n : undefined;
};
const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;
const sha40 = (v: unknown): string | undefined =>
  typeof v === "string" && SHA_RE.test(v) ? v : undefined;
const parseIsoMs = (v: unknown): number | undefined => {
  const ms = typeof v === "string" && v.length > 0 ? Date.parse(v) : Number.NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
};
const emptyPlan = (reason: string, failedClosed = false): CancelPlan => ({
  cancelIds: [],
  reason,
  failedClosed,
});
const failedPlan = (reason: string): CancelPlan => emptyPlan(reason, true);
const isValidBranch = (b: string | undefined): b is string =>
  b !== undefined && BRANCH_RE.test(b) && !b.includes("..");
const defaultSleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export function parseGraceMs(env: Readonly<Record<string, string | undefined>>): number | string {
  const raw = env[GRACE_MS_ENV];
  if (raw === undefined || raw === "") return DEFAULT_GRACE_MS;
  const value = NON_NEG_INT_RE.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(value) ? value : `invalid ${GRACE_MS_ENV}`;
}

function validateLiveQueue(queue: QueueSnapshot): ReadonlySet<string> | string {
  if (queue.status !== "ok") return `queue read failed: ${queue.reason}`;
  if (!queue.complete) return "queue snapshot incomplete";
  if (nonNegInt(queue.totalCount) === undefined) return "invalid queue totalCount";
  if (!Number.isFinite(queue.readStartedAtMs) || queue.readStartedAtMs <= 0)
    return "invalid queue read timestamp";
  if (queue.baseBranch.length === 0) return "missing base branch";
  const liveShas = new Set<string>();
  for (const rawSha of queue.headShas) {
    const valid = sha40(rawSha);
    if (valid === undefined) return "malformed head commit sha in queue";
    liveShas.add(valid);
  }
  return liveShas;
}

type RunCheckCtx = {
  readonly liveShas: ReadonlySet<string>;
  readonly prefix: string;
  readonly workflowPaths: ReadonlySet<string> | undefined;
  readonly ownRunId: number | undefined;
  readonly ownHeadSha: string | undefined;
  readonly eventName: string | undefined;
  readonly readStartedAtMs: number;
  readonly graceMs: number;
};

function isPastGrace(run: MergeGroupRun, readStartedAtMs: number, graceMs: number): boolean {
  if (!Number.isFinite(run.createdAtMs) || run.createdAtMs <= 0) return false;
  const isRerun = run.runAttempt !== undefined && run.runAttempt > 1;
  const startedMs = run.runStartedAtMs;
  if (isRerun && startedMs !== undefined && (!Number.isFinite(startedMs) || startedMs <= 0))
    return false;
  // Use createdAtMs by default; use runStartedAtMs only for re-runs (run_attempt > 1).
  const refMs =
    isRerun && startedMs !== undefined && startedMs > run.createdAtMs ? startedMs : run.createdAtMs;
  return readStartedAtMs - refMs >= graceMs;
}

function shouldCancelRun(run: MergeGroupRun, ctx: RunCheckCtx): boolean {
  if (run.event !== "merge_group" || !ACTIVE_STATUSES.has(run.status)) return false;
  if (posInt(run.id) === undefined) return false;
  if (ctx.ownRunId !== undefined && run.id === ctx.ownRunId) return false;
  if (ctx.workflowPaths !== undefined) {
    if (typeof run.path !== "string" || !ctx.workflowPaths.has(run.path)) return false;
  }
  const headSha = sha40(run.headSha);
  // Load-bearing rule: never cancel a run whose head SHA is still live in the queue.
  if (headSha === undefined || ctx.liveShas.has(headSha)) return false;
  if (ctx.eventName === "push" && ctx.ownHeadSha !== undefined && headSha === ctx.ownHeadSha)
    return false;
  if (!run.headBranch.startsWith(ctx.prefix)) return false;
  return isPastGrace(run, ctx.readStartedAtMs, ctx.graceMs);
}

export function planObsoleteMergeGroupCancellations(params: {
  readonly queue: QueueSnapshot;
  readonly runs: readonly MergeGroupRun[];
  readonly ownRunId?: number;
  readonly ownHeadSha?: string;
  readonly eventName?: string;
  readonly workflowFiles?: readonly string[];
  readonly graceMs?: number;
}): CancelPlan {
  const {
    queue,
    runs,
    ownRunId,
    ownHeadSha,
    eventName,
    workflowFiles,
    graceMs = DEFAULT_GRACE_MS,
  } = params;
  if (ownRunId !== undefined && posInt(ownRunId) === undefined)
    return emptyPlan("invalid own run id");
  if (ownHeadSha !== undefined && sha40(ownHeadSha) === undefined)
    return emptyPlan("invalid own head sha");
  if (!Number.isFinite(graceMs) || graceMs < 0) return emptyPlan("invalid grace period");
  const liveShas = validateLiveQueue(queue);
  if (typeof liveShas === "string" || queue.status !== "ok")
    return failedPlan(typeof liveShas === "string" ? liveShas : "invalid queue");
  const workflowPaths =
    workflowFiles !== undefined
      ? new Set(workflowFiles.map((file) => `.github/workflows/${file}`))
      : undefined;
  const checkCtx: RunCheckCtx = {
    liveShas,
    prefix: `gh-readonly-queue/${queue.baseBranch}/`,
    workflowPaths,
    ownRunId,
    ownHeadSha,
    eventName,
    readStartedAtMs: queue.readStartedAtMs,
    graceMs,
  };
  const ids = new Set<number>();
  for (const run of runs) if (shouldCancelRun(run, checkCtx)) ids.add(run.id);
  const cancelIds = [...ids].sort((a, b) => a - b);
  return {
    cancelIds,
    reason:
      cancelIds.length > 0 ? `cancel ${cancelIds.length} obsolete run(s)` : "nothing to cancel",
    failedClosed: false,
  };
}

function parseQueuePage(raw: unknown): QueuePage {
  const root = rec(raw);
  if (root === undefined) return { status: "error", reason: "non-object graphql response" };
  if (Array.isArray(root.errors) && root.errors.length > 0)
    return { status: "error", reason: "graphql errors returned" };
  const entries = rec(rec(rec(rec(root.data)?.repository)?.mergeQueue)?.entries);
  if (entries === undefined) return { status: "error", reason: "missing mergeQueue.entries" };
  const pageInfo = rec(entries.pageInfo);
  const totalCount = nonNegInt(entries.totalCount);
  const hasNextPage = pageInfo?.hasNextPage;
  const { nodes } = entries;
  if (totalCount === undefined || typeof hasNextPage !== "boolean" || !Array.isArray(nodes))
    return { status: "error", reason: "malformed mergeQueue.entries payload" };
  const headShas: string[] = [];
  for (const rawNode of nodes) {
    const node = rec(rawNode);
    if (node === undefined) return { status: "error", reason: "malformed queue entry node" };
    if (node.headCommit === null || node.headCommit === undefined) {
      if (node.state !== "QUEUED") {
        return {
          status: "error",
          reason: "missing headCommit outside QUEUED state",
          transient: NON_QUEUED_ENTRY_STATES.has(node.state),
        };
      }
      continue;
    }
    const oid = sha40(rec(node.headCommit)?.oid);
    if (oid === undefined) return { status: "error", reason: "malformed headCommit.oid" };
    headShas.push(oid);
  }
  return {
    status: "ok",
    totalCount,
    hasNextPage,
    endCursor: nonEmptyStr(pageInfo?.endCursor),
    nodeCount: nodes.length,
    headShas,
  };
}

export function parseQueueResponse(
  raw: unknown,
  baseBranch: string,
  readStartedAtMs: number,
): QueueSnapshot {
  const page = parseQueuePage(raw);
  return page.status !== "ok"
    ? page
    : {
        status: "ok",
        readStartedAtMs,
        baseBranch,
        complete: !page.hasNextPage && page.nodeCount === page.totalCount,
        totalCount: page.totalCount,
        headShas: page.headShas,
      };
}

function parseWorkflowRun(rawRun: unknown): MergeGroupRun | undefined {
  const item = rec(rawRun);
  if (item === undefined) return undefined;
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
  )
    return undefined;
  const path = nonEmptyStr(item.path);
  const runStartedAtMs = parseIsoMs(item.run_started_at);
  const runAttempt = posInt(item.run_attempt);
  return {
    id,
    event,
    status,
    headSha,
    headBranch,
    ...(path !== undefined ? { path } : {}),
    createdAtMs,
    ...(runStartedAtMs !== undefined ? { runStartedAtMs } : {}),
    ...(runAttempt !== undefined ? { runAttempt } : {}),
  };
}

export function parseWorkflowRunsResponse(raw: unknown): MergeGroupRun[] | undefined {
  const list = rec(raw)?.workflow_runs;
  if (!Array.isArray(list)) return undefined;
  const runs: MergeGroupRun[] = [];
  for (const rawRun of list) {
    const parsed = parseWorkflowRun(rawRun);
    if (parsed !== undefined) runs.push(parsed);
  }
  return runs;
}

function parseBranchRef(value: unknown): string | undefined {
  const ref = nonEmptyStr(value);
  const branch = ref !== undefined && ref.startsWith("refs/heads/") ? ref.slice(11) : undefined;
  return isValidBranch(branch) ? branch : undefined;
}

function parseBaseBranch(
  eventName: string,
  payload: Dict | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (eventName === "merge_group") return parseBranchRef(rec(payload?.merge_group)?.base_ref);
  if (eventName === "push") return parseBranchRef(payload?.ref ?? env.GITHUB_REF);
  const raw = nonEmptyStr(rec(payload?.repository)?.default_branch ?? env.DEFAULT_BRANCH);
  return isValidBranch(raw) ? raw : undefined;
}

function parseRepo(raw: string | undefined): readonly [string, string] | undefined {
  const parts = nonEmptyStr(raw)?.split("/") ?? [];
  const [owner, repo] = parts;
  if (
    parts.length !== 2 ||
    owner === undefined ||
    repo === undefined ||
    !SEGMENT_RE.test(owner) ||
    !SEGMENT_RE.test(repo)
  )
    return undefined;
  return [owner, repo];
}

function parseWorkflowFiles(raw: string | undefined): string[] | undefined {
  const value = nonEmptyStr(raw);
  if (value === undefined) return undefined;
  const files = value.split(",").map((part) => part.trim());
  if (files.length === 0 || files.some((file) => !WORKFLOW_FILE_RE.test(file))) return undefined;
  return [...new Set(files)];
}

export function parseContext(
  env: Readonly<Record<string, string | undefined>>,
  readFile: (path: string) => string,
): CancelContext | string {
  const eventName = nonEmptyStr(env.GITHUB_EVENT_NAME);
  if (eventName === undefined || !SUPPORTED_EVENTS.has(eventName))
    return `unsupported event: ${eventName ?? "missing"}`;
  const repoPair = parseRepo(env.GITHUB_REPOSITORY);
  if (repoPair === undefined) return "invalid GITHUB_REPOSITORY";
  const workflowFiles = parseWorkflowFiles(env.WORKFLOW_FILES ?? env.WORKFLOW_FILE);
  if (workflowFiles === undefined) return "invalid WORKFLOW_FILES";
  const runIdRaw = nonEmptyStr(env.GITHUB_RUN_ID);
  const ownRunId =
    runIdRaw !== undefined && POS_INT_RE.test(runIdRaw) ? posInt(Number(runIdRaw)) : undefined;
  const ownHeadSha = sha40(env.GITHUB_SHA);
  const eventPath = nonEmptyStr(env.GITHUB_EVENT_PATH);
  if (ownRunId === undefined || ownHeadSha === undefined || eventPath === undefined)
    return "invalid run id, head sha, or event path";
  const baseBranch = parseBaseBranch(
    eventName,
    rec(JSON.parse(readFile(eventPath)) as unknown),
    env,
  );
  if (baseBranch === undefined) return `invalid base branch for ${eventName}`;
  return {
    eventName,
    owner: repoPair[0],
    repo: repoPair[1],
    baseBranch,
    workflowFiles,
    ownRunId,
    ownHeadSha,
  };
}

const MERGE_QUEUE_QUERY = `query($owner: String!, $repo: String!, $branch: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    mergeQueue(branch: $branch) {
      entries(first: 100, after: $after) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { state headCommit { oid } }
      }
    }
  }
}`;

function fetchQueueAttempt(
  ctx: CancelContext,
  readStartedAtMs: number,
  ghGraphql: CancelDeps["ghGraphql"],
): QueueSnapshot {
  const headShas: string[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  let expectedTotal: number | undefined;
  let nodeCount = 0;
  for (let i = 0; i < MAX_PAGES; i++) {
    const vars: Record<string, string> = {
      owner: ctx.owner,
      repo: ctx.repo,
      branch: ctx.baseBranch,
    };
    if (after !== undefined) vars.after = after;
    const page = parseQueuePage(ghGraphql(MERGE_QUEUE_QUERY, vars));
    if (page.status !== "ok") return page;
    expectedTotal ??= page.totalCount;
    if (page.totalCount !== expectedTotal)
      return { status: "error", reason: TOTAL_COUNT_CHANGED_REASON };
    nodeCount += page.nodeCount;
    headShas.push(...page.headShas);
    if (!page.hasNextPage)
      return {
        status: "ok",
        readStartedAtMs,
        baseBranch: ctx.baseBranch,
        complete: nodeCount === expectedTotal,
        totalCount: expectedTotal,
        headShas,
      };
    if (page.endCursor === undefined || seen.has(page.endCursor))
      return { status: "error", reason: "incomplete queue page: missing or repeated endCursor" };
    seen.add(page.endCursor);
    after = page.endCursor;
  }
  return { status: "error", reason: "incomplete queue page: hasNextPage true after max pages" };
}

function fetchQueueSnapshot(
  ctx: CancelContext,
  readStartedAtMs: number,
  deps: CancelDeps,
): QueueSnapshot {
  const sleep = deps.sleep ?? defaultSleep;
  for (let attempt = 0; attempt <= MAX_QUEUE_RETRIES; attempt++) {
    const snapshot = fetchQueueAttempt(ctx, readStartedAtMs, deps.ghGraphql);
    if (
      snapshot.status === "error" &&
      snapshot.reason === TOTAL_COUNT_CHANGED_REASON &&
      attempt < MAX_QUEUE_RETRIES
    ) {
      sleep(QUEUE_RETRY_DELAY_MS);
      continue;
    }
    return snapshot;
  }
  return { status: "error", reason: TOTAL_COUNT_CHANGED_REASON };
}

type RunsRead = { readonly runs: MergeGroupRun[]; readonly notice?: string };

// The REST listing supplies candidates. Only the complete queue snapshot establishes liveness.
function fetchRunsForStatus(
  ctx: CancelContext,
  status: (typeof QUERIED_STATUSES)[number],
  ghRest: CancelDeps["ghRest"],
): RunsRead | string {
  const collected: MergeGroupRun[] = [];
  let rawCount = 0;
  let totalCount: number | undefined;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const raw = ghRest(
      "GET",
      `repos/${ctx.owner}/${ctx.repo}/actions/runs?event=merge_group&status=${status}&per_page=100&page=${page}`,
    );
    const list = rec(raw)?.workflow_runs;
    const parsed = parseWorkflowRunsResponse(raw);
    if (!Array.isArray(list) || parsed === undefined) return "malformed workflow runs response";
    totalCount = nonNegInt(rec(raw)?.total_count);
    rawCount += list.length;
    collected.push(...parsed);
    if (totalCount !== undefined) {
      if (rawCount >= totalCount) return { runs: collected };
      if (list.length === 0)
        return {
          runs: collected,
          notice: `incomplete workflow runs page (${status}): truncated at ${rawCount}/${totalCount}`,
        };
    } else if (list.length < 100) return { runs: collected };
  }
  return {
    runs: collected,
    notice: `incomplete workflow runs page (${status}): exceeded ${MAX_PAGES} pages at ${rawCount}/${totalCount ?? "unknown"}`,
  };
}

export function runCancelObsoleteMergeGroups(
  env: Readonly<Record<string, string | undefined>>,
  deps: CancelDeps,
  graceOverrideMs?: number,
): CancelPlan {
  const graceMs = graceOverrideMs ?? parseGraceMs(env);
  if (typeof graceMs === "string") return emptyPlan(graceMs);
  let ctx: CancelContext | string;
  try {
    ctx = parseContext(env, deps.readFile);
  } catch {
    return emptyPlan("failed to parse event payload");
  }
  if (typeof ctx === "string") return emptyPlan(ctx);
  // Capture readStartedAtMs once before the first GraphQL attempt so retries never weaken grace.
  const readStartedAtMs = deps.nowMs();
  let queue: QueueSnapshot;
  try {
    queue = fetchQueueSnapshot(ctx, readStartedAtMs, deps);
  } catch {
    return failedPlan("queue read failed: gh graphql call failed");
  }
  if (queue.status === "error") {
    const reason = `queue read failed: ${queue.reason}`;
    if (queue.transient !== true) return failedPlan(reason);
    deps.log(`::warning::${reason}; skipped cancellation`);
    return emptyPlan(reason);
  }
  if (!queue.complete) return failedPlan("queue snapshot incomplete");
  const runs: MergeGroupRun[] = [];
  for (const status of QUERIED_STATUSES) {
    let result: RunsRead | string;
    try {
      result = fetchRunsForStatus(ctx, status, deps.ghRest);
    } catch (error) {
      if (error instanceof SyntaxError) return failedPlan("malformed workflow runs response");
      return failedPlan(`workflow runs read failed (${status})`);
    }
    if (typeof result === "string") return failedPlan(result);
    if (result.notice !== undefined) deps.log(`::notice::${result.notice}`);
    runs.push(...result.runs);
  }
  const plan = planObsoleteMergeGroupCancellations({
    queue,
    runs,
    ownRunId: ctx.ownRunId,
    ownHeadSha: ctx.ownHeadSha,
    eventName: ctx.eventName,
    workflowFiles: ctx.workflowFiles,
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
  if (plan.failedClosed) {
    console.error(`cancel-obsolete-merge-groups: failed closed: ${plan.reason}`);
    process.exitCode = 1;
  } else {
    console.log(
      `cancel-obsolete-merge-groups: cancelled=${plan.cancelIds.length} reason="${plan.reason}"`,
    );
  }
}
