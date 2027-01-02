import { spawnSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";

import { redact } from "./git-ops.ts";
import { restReads, type RestWindow } from "./rest-reads.ts";
import { DEFAULT_CONFIG as CONFIG, isBackoffWakeTitle, type PullSnapshot } from "./types.ts";
export const ghToken = (): string => {
  const run = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], { timeout: 5_000 });
  return run.status === 0 ? String(run.stdout) : "";
};
type Options = Record<"repo" | "token", string> &
  Partial<{
    transport: (url: string, init: RequestInit) => Promise<Response>;
    sleep: (ms: number, signal?: AbortSignal) => Promise<unknown>;
    now: () => number;
    retryBudgetMs: number;
    baseDelayMs: number;
  }>;
export type CommitStatus = Record<"state" | "context" | "description", string> &
  Partial<Record<"target_url", string>>;
export class GitHubError extends Error {
  readonly status: number;
  readonly rateLimited: boolean;
  constructor(status: number, message: string, options?: { rateLimited?: boolean }) {
    super(message);
    this.status = status;
    this.rateLimited = options?.rateLimited === true;
  }
}
export class WaitDeadlineError extends Error {
  constructor() {
    super("land queue wait timed out");
  }
}
type RestPage<T> = { data: T; link: string | null };
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
type Node = Omit<PullSnapshot, "labels"> & {
  labels: { nodes: { name: string }[] };
  reviewThreads: Page<{ isResolved: boolean }>;
  timelineItems: { nodes: { createdAt: string; label: { name: string } }[] };
};
export type OverlapPull = Pick<
  PullSnapshot,
  "number" | "state" | "isFork" | "headSha" | "headRef" | "baseRef"
> & {
  baseSha: string;
  changedFiles: number;
  labels: Page<{ name: string }>;
  files: Page<{ path: string; changeType: string }> | null;
};
const UNSTARTED = ["queued", "pending", "waiting", "requested"];
const PAGE = "pageInfo{hasNextPage endCursor}";
const THREADS = `reviewThreads(first:100){${PAGE} nodes{isResolved}}`;
const FIELDS = `number title body state isDraft isFork:isCrossRepository headSha:headRefOid
headRef:headRefName baseRef:baseRefName labels(first:100){nodes{name}}
${THREADS}
timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt label{name}}}}`;
const OPEN = `pullRequests(states:OPEN,first:50,after:$after){${PAGE} nodes{${FIELDS}}}`;
const inRepo = (vars: string, body: string) =>
  `query($owner:String!,$name:String!,${vars}){repository(owner:$owner,name:$name){${body}}}`;
function snapshot({ labels, reviewThreads, timelineItems, ...pull }: Node): PullSnapshot {
  const queue = [CONFIG.landLabel, CONFIG.urgentLabel];
  const queued = timelineItems.nodes.findLast((e) => queue.includes(e.label.name.toLowerCase()));
  const open = reviewThreads.nodes.filter((thread) => !thread.isResolved).length;
  return {
    ...pull,
    labels: labels.nodes.map((label) => label.name),
    unresolvedThreadCount: open + Number(reviewThreads.pageInfo.hasNextPage),
    requeueCount: 0,
    queuedAt: Date.parse(queued?.createdAt ?? ""),
  };
}
const isRateLimit = (errors: unknown) =>
  Array.isArray(errors) &&
  errors.some((e: { type?: unknown } | null) => /^RATE_LIMIT(?:ED)?$/u.test(String(e?.type)));
export const isRateLimitDetail = (detail: string): boolean =>
  /rate limit|abuse detection/iu.test(detail);
const rateLimited = ({ status, headers }: Response, detail: string) =>
  status === 429 ||
  (status === 403 &&
    (headers.has("retry-after") ||
      headers.get("x-ratelimit-remaining") === "0" ||
      isRateLimitDetail(detail)));

function retryHint(response: Response, detail: string, now: number): number | undefined {
  const { status, headers } = response;
  const spent = headers.get("x-ratelimit-remaining") === "0";
  const after = headers.get("retry-after");
  if (status < 500 && !rateLimited(response, detail)) return undefined;
  if (after !== null)
    return /^\d+$/u.test(after) ? Number(after) * 1000 : Date.parse(after) - now || 0;
  if (spent) return Number(headers.get("x-ratelimit-reset")) * 1000 - now || 0;
  return /secondary rate|abuse detection/iu.test(detail) ? 60_000 : 0;
}
function requestTimeoutMs(timeLeft: number, retryLeft: number): number {
  if (timeLeft <= 0) throw new WaitDeadlineError();
  return Math.max(0, Math.min(30_000, timeLeft, retryLeft));
}

function build(options: Options) {
  const { repo, token, transport = fetch, retryBudgetMs = 240_000, baseDelayMs = 1000 } = options;
  const { now = Date.now } = options;
  const sleep =
    options.sleep ?? ((ms: number, signal?: AbortSignal) => setTimeout(ms, undefined, { signal }));
  const clean = (text: string) => redact(text.replaceAll(token, "***")).slice(0, 500);
  const [owner, name] = repo.split("/");
  const api = `/repos/${repo}`;
  const cache = new Map<string, RestPage<unknown> & { etag: string }>();
  async function requestPage<T>(
    verb: string,
    path: string,
    body?: object,
    retry = verb !== "POST",
    window?: RestWindow,
  ): Promise<RestPage<T>> {
    const url = `https://api.github.com${path}`;
    const cached = verb === "GET" ? cache.get(url) : undefined;
    const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}` };
    if (cached) Object.assign(headers, { "if-none-match": cached.etag });
    const started = now();
    const deadline = started + retryBudgetMs;
    const readDeadline = window?.deadline ?? Infinity;
    let attemptDeadline = deadline;
    for (let delay = baseDelayMs; ; delay = Math.min(2 * delay, 30_000)) {
      window?.signal.throwIfAborted();
      const current = now();
      const timeLeft = readDeadline - current;
      const left = requestTimeoutMs(timeLeft, attemptDeadline - current);
      const timeout = AbortSignal.timeout(left);
      const signal = window === undefined ? timeout : AbortSignal.any([timeout, window.signal]);
      const init = { method: verb, headers, body: body ? JSON.stringify(body) : null, signal };
      const result = await attempt<T>(url, init, cached);
      window?.signal.throwIfAborted();
      if (result.ok) return result.page;
      const { status, detail, hint, limited } = result;
      const summary = `GitHub ${verb} ${path} failed (${status}): ${clean(detail)}`;
      if (!retry || hint === undefined)
        throw new GitHubError(status, summary, { rateLimited: limited });
      if (window !== undefined && status === 0 && timeout.aborted && left === Math.max(0, timeLeft))
        throw new WaitDeadlineError();
      attemptDeadline = window !== undefined && limited ? started + 3_700_000 : deadline;
      await pauseBeforeRetry(
        Math.max(delay, hint),
        attemptDeadline,
        window,
        new GitHubError(status, summary, { rateLimited: limited }),
      );
    }
  }
  async function pauseBeforeRetry(
    wait: number,
    retryDeadline: number,
    window: RestWindow | undefined,
    error: GitHubError,
  ) {
    const readDeadline = window?.deadline ?? Infinity;
    const remaining = Math.min(readDeadline, retryDeadline) - now();
    if (wait >= remaining) {
      if (readDeadline > retryDeadline) throw error;
      if (remaining > 0) await sleep(remaining, window?.signal);
      throw new WaitDeadlineError();
    }
    await sleep(wait, window?.signal);
    if (now() >= readDeadline) throw new WaitDeadlineError();
    if (now() >= retryDeadline) throw error;
  }
  async function attempt<T>(
    url: string,
    init: RequestInit,
    cached: (RestPage<unknown> & { etag: string }) | undefined,
  ) {
    try {
      const response = await transport(url, init);
      if (response.status === 304 && cached)
        return { ok: true, page: cached as RestPage<T> } as const;
      const detail = await response.text();
      if (!response.ok)
        return {
          ok: false,
          status: response.status,
          detail,
          hint: retryHint(response, detail, now()),
          limited: rateLimited(response, detail),
        } as const;
      const data: unknown = detail ? JSON.parse(detail) : null;
      const etag = response.headers.get("etag");
      const page = { data, link: response.headers.get("link") };
      if (init.method === "GET") {
        if (etag === null) cache.delete(url);
        else cache.set(url, { ...page, etag });
      }
      return { ok: true, page: page as RestPage<T> } as const;
    } catch (error) {
      return { ok: false, status: 0, detail: String(error), hint: 0, limited: false } as const;
    }
  }
  const request = async <T>(verb: string, path: string, body?: object, retry?: boolean) =>
    (await requestPage<T>(verb, path, body, retry)).data;
  async function query<T>(text: string, variables: object, window?: RestWindow): Promise<T> {
    const body = { query: text, variables: { owner, name, ...variables } };
    type Result = { data?: { repository: T }; errors?: unknown };
    const { data: result } = await requestPage<Result>(
      "POST",
      "/graphql",
      body,
      window === undefined,
      window,
    );
    if (result.errors === undefined && result.data) return result.data.repository;
    const cause = isRateLimit(result.errors) ? "failed (rate limit exhausted)" : "failed";
    throw new Error(
      `GitHub GraphQL ${cause}: ${clean(JSON.stringify(result.errors ?? "no data"))}`,
    );
  }
  async function threads(number: number) {
    const text = inRepo("$number:Int!", `pullRequest(number:$number){${THREADS}}`);
    type Found = { pullRequest: Pick<Node, "reviewThreads"> };
    return (await query<Found>(text, { number })).pullRequest.reviewThreads;
  }
  const workflowPath = (file: string, leaf: string) =>
    `${api}/actions/workflows/${encodeURIComponent(file)}/${leaf}`;
  async function search<T>(path: string, match: (row: T) => boolean, cap: number) {
    for (let page = 1; page <= cap; page++) {
      type Body = T[] | { workflow_runs: T[] };
      const body = await request<Body>("GET", `${path}per_page=100&page=${page}`);
      const rows = Array.isArray(body) ? body : body.workflow_runs;
      const found = rows.find(match);
      if (found !== undefined || rows.length < 100) return found;
    }
    throw new Error(`GitHub GET ${path} exceeded ${cap} pages`);
  }
  type Match = { batchId?: string; headSha?: string; sinceMs?: number; dispatchedAtMs?: number };
  // `confirm` rejects to stop the dispatch; no dispatch is sent after `deadline`.
  type Dispatch = Match & { deadline?: number; confirm?: () => Promise<void> };
  type Run = Record<"created_at" | "head_sha", string> &
    Partial<Record<"display_title" | "name", string>> & { id: number };
  async function findDispatchedRun(file: string, ref: string, match: Match) {
    const { batchId, headSha, sinceMs = now() - 300_000 } = match;
    const since = Math.floor(sinceMs / 1000) * 1000;
    const created = `>=${new Date(since).toISOString()}`;
    const filters = new URLSearchParams({ event: "workflow_dispatch", branch: ref, created });
    const named = (title: string) => title.split(/[^\w.-]+/u).filter(Boolean);
    const matches = (run: Run) =>
      Date.parse(run.created_at) >= since &&
      (batchId === undefined
        ? run.head_sha === headSha
        : named(run.display_title ?? run.name ?? "").includes(batchId));
    return (await search(workflowPath(file, `runs?${filters}&`), matches, 5))?.id;
  }
  async function wakeWorkflow(file: string, ref: string): Promise<"waiting" | "dispatched"> {
    const path = `${workflowPath(file, "runs")}?branch=${encodeURIComponent(ref)}&per_page=20`;
    const { workflow_runs } = await request<{
      workflow_runs: { status: string; display_title?: string }[];
    }>("GET", path);
    if (
      workflow_runs.some(
        ({ status, display_title }) =>
          UNSTARTED.includes(status) && !isBackoffWakeTitle(display_title),
      )
    )
      return "waiting";
    await request("POST", workflowPath(file, "dispatches"), { ref });
    return "dispatched";
  }
  const optional = <T>(path: string): Promise<T | undefined> =>
    request<T>("GET", path).catch((error: unknown) => {
      if (error instanceof GitHubError && error.status === 404) return undefined;
      throw error;
    });
  const patch = (number: number, body: object) => request("PATCH", `${api}/pulls/${number}`, body);
  const tolerate =
    (status: number, text = `(${status})`) =>
    (error: unknown) => {
      if (!(error instanceof GitHubError)) throw error;
      if (error.status !== status && !error.message.includes(text)) throw error;
    };
  const remove = (path: string) => request("DELETE", path).catch(tolerate(404, "does not exist"));
  return {
    ...restReads({
      repo,
      getPage: (path, window) => requestPage("GET", path, undefined, true, window),
      threads,
    }),
    /** The publication reads, with every request, retry and wait bounded by the window. */
    within: (window: RestWindow): PublicationReads =>
      restReads({
        repo,
        getPage: (path) => requestPage("GET", path, undefined, true, window),
        threads,
      }),
    findDispatchedRun,
    wakeWorkflow,
    async dispatchWorkflow(file: string, ref: string, match: Dispatch, inputs: object) {
      const { deadline = Infinity, confirm, dispatchedAtMs = -Infinity } = match;
      const existing = await findDispatchedRun(file, ref, match);
      if (existing !== undefined || now() - dispatchedAtMs < 300_000) return existing;
      await confirm?.();
      if (now() >= deadline) throw new Error(`${file} was not dispatched before its deadline`);
      await request("POST", workflowPath(file, "dispatches"), { ref, inputs });
      return existing;
    },
    rerunFailedJobs: (id: number) => request("POST", `${api}/actions/runs/${id}/rerun-failed-jobs`),
    workflowRunRest: async (id: number) => {
      const run = await optional<Record<string, unknown>>(`${api}/actions/runs/${id}`);
      if (run === undefined) return undefined;
      if (typeof run["status"] !== "string" || run["status"] === "")
        throw new Error("GitHub returned malformed workflow run; action: retry the command");
      const conclusion = typeof run["conclusion"] === "string" ? run["conclusion"] : null;
      return {
        id: typeof run["id"] === "number" ? run["id"] : id,
        status: run["status"],
        conclusion,
      };
    },
    cancelRun: (id: number) =>
      request("POST", `${api}/actions/runs/${id}/cancel`).catch(tolerate(409)),
    async pull(number: number): Promise<PullSnapshot> {
      const text = inRepo("$number:Int!", `pullRequest(number:$number){${FIELDS}}`);
      return snapshot((await query<{ pullRequest: Node }>(text, { number })).pullRequest);
    },
    async overlapPulls(number: number, head: string): Promise<OverlapPull[]> {
      const text = inRepo(
        "$after:String,$number:Int!",
        `
        pullRequest(number:$number){headSha:headRefOid}
        pullRequests(states:OPEN,first:50,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){
          ${PAGE} nodes{number state isFork:isCrossRepository headSha:headRefOid headRef:headRefName
            baseRef:baseRefName baseSha:baseRefOid changedFiles
            labels(first:100){${PAGE} nodes{name}} files(first:100){${PAGE} nodes{path changeType}}}}
      `,
      );
      type Found = { pullRequest: { headSha: string } | null; pullRequests: Page<OverlapPull> };
      const window = { deadline: now() + 8_000, signal: AbortSignal.timeout(8_000) };
      const pulls: OverlapPull[] = [];
      const seen = new Set<string | null>();
      let after: string | null = null;
      while (seen.size < 10 && !seen.has(after)) {
        seen.add(after);
        const { pullRequest, pullRequests }: Found = await query(text, { number, after }, window);
        if (pullRequest?.headSha !== head)
          throw new Error("requested head changed or PR is missing");
        pulls.push(...pullRequests.nodes);
        if (!pullRequests.pageInfo.hasNextPage) return pulls;
        after = pullRequests.pageInfo.endCursor;
      }
      throw new Error("open PR pagination is incomplete");
    },
    async openPulls(after: string | null = null): Promise<PullSnapshot[]> {
      const text = inRepo("$after:String", OPEN);
      const found = await query<{ pullRequests: Page<Node> }>(text, { after });
      const { nodes, pageInfo } = found.pullRequests;
      const rest = pageInfo.hasNextPage ? await this.openPulls(pageInfo.endCursor) : [];
      return [...nodes.map(snapshot), ...rest];
    },
    setBody: (number: number, body: string) => patch(number, { body }),
    retarget: (number: number, base: string) => patch(number, { base }),
    addLabel: (number: number, label: string) =>
      request("POST", `${api}/issues/${number}/labels`, { labels: [label] }, true),
    removeLabel: (number: number, label: string) =>
      remove(`${api}/issues/${number}/labels/${encodeURIComponent(label)}`),
    async commentFailure(number: number, dedupeKey: string, body: string): Promise<boolean> {
      const marker = `<!-- ao-land-failure: ${dedupeKey} -->`;
      const path = `${api}/issues/${number}/comments`;
      const seen = (comment: { body: string }) => comment.body.includes(marker);
      if ((await search(`${path}?`, seen, 50)) !== undefined) return false;
      await request("POST", path, { body: body.includes(marker) ? body : `${marker}\n${body}` });
      return true;
    },
    postStatus: (sha: string, status: CommitStatus) =>
      request("POST", `${api}/statuses/${sha}`, status, true),
    async releasePublished(tag: string): Promise<boolean> {
      const found = await optional<{ draft: boolean; assets: unknown[] }>(
        `${api}/releases/tags/${tag}`,
      );
      return found?.draft === false && found.assets.length === 7;
    },
    deleteBranch: (branch: string) =>
      remove(`${api}/git/refs/heads/${encodeURIComponent(branch).replaceAll("%2F", "/")}`),
  };
}
type PublicationReads = Pick<ReturnType<typeof restReads>, "latestPushRunsRest" | "runJobsRest">;
export type GitHub = ReturnType<typeof build>;
export const createGitHub: (options: Options) => GitHub = build;
