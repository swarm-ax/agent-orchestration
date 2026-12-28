import { DEFAULT_CONFIG as CONFIG, type PullSnapshot } from "./types.ts";
type Options = Record<"repo" | "token", string> &
  Partial<{
    transport: (url: string, init: RequestInit) => Promise<Response>;
    retryBudgetMs: number;
    baseDelayMs: number;
  }>;
export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
type Node = Omit<PullSnapshot, "labels"> & {
  labels: { nodes: { name: string }[] };
  reviewThreads: Page<{ isResolved: boolean }>;
  timelineItems: { nodes: { createdAt: string; label: { name: string } }[] };
};
const PAGE = "pageInfo{hasNextPage endCursor}";
const FIELDS = `number title body state isDraft isFork:isCrossRepository headSha:headRefOid
headRef:headRefName baseRef:baseRefName labels(first:100){nodes{name}}
reviewThreads(first:100){${PAGE} nodes{isResolved}}
timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt label{name}}}}`;
const ACTIVE = ["queued", "in_progress", "waiting", "pending", "requested"];
const OPEN = `pullRequests(states:OPEN,first:50,after:$after){${PAGE} nodes{${FIELDS}}}`;
const inRepo = (vars: string, body: string) =>
  `query($owner:String!,$name:String!,${vars}){repository(owner:$owner,name:$name){${body}}}`;
function snapshot({ labels, reviewThreads, timelineItems, ...pull }: Node): PullSnapshot {
  const queue = [CONFIG.landLabel, CONFIG.urgentLabel];
  const queued = timelineItems.nodes.findLast(({ label }) =>
    queue.includes(label.name.toLowerCase()),
  );
  const open = reviewThreads.nodes.filter((thread) => !thread.isResolved).length;
  return {
    ...pull,
    labels: labels.nodes.map((label) => label.name),
    unresolvedThreadCount: open + Number(reviewThreads.pageInfo.hasNextPage),
    requeueCount: 0,
    queuedAt: Date.parse(queued?.createdAt ?? ""),
  };
}
function build(options: Options) {
  const { repo, token, transport = fetch, retryBudgetMs = 240_000, baseDelayMs = 1000 } = options;
  const [owner, name] = repo.split("/");
  const api = `/repos/${repo}`;
  const cache = new Map<string, { etag: string; data: unknown }>();
  async function request<T>(verb: string, path: string, body?: object, retry = verb !== "POST") {
    const url = `https://api.github.com${path}`;
    const cached = verb === "GET" ? cache.get(url) : undefined;
    const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}` };
    if (cached) Object.assign(headers, { "if-none-match": cached.etag });
    for (let waited = 0, delay = baseDelayMs; ; waited += delay, delay += Math.min(delay, 3e4)) {
      let status = 0;
      let detail: string;
      try {
        const init = { method: verb, headers, body: body ? JSON.stringify(body) : null };
        const response = await transport(url, { ...init, signal: AbortSignal.timeout(30_000) });
        if (response.status === 304 && cached) return cached.data as T;
        detail = await response.text();
        ({ status } = response);
        if (response.ok) {
          const data: unknown = detail ? JSON.parse(detail) : null;
          const etag = response.headers.get("etag");
          if (verb === "GET" && etag !== null) cache.set(url, { etag, data });
          return data as T;
        }
      } catch (error) {
        [detail, status] = [String(error), 0];
      }
      const fatal = status !== 0 && status !== 429 && status < 500;
      if (!retry || fatal || waited + delay > retryBudgetMs) {
        const safe = detail.replaceAll(token, "***").slice(0, 500);
        throw new GitHubError(status, `GitHub ${verb} ${path} failed (${status}): ${safe}`);
      }
      await new Promise((done) => setTimeout(done, delay));
    }
  }
  async function query<T>(text: string, variables: object): Promise<T> {
    const body = { query: text, variables: { owner, name, ...variables } };
    type Result = { data?: { repository: T }; errors?: unknown };
    const result = await request<Result>("POST", "/graphql", body, true);
    if (result.errors === undefined && result.data) return result.data.repository;
    throw new Error(`GitHub GraphQL failed: ${JSON.stringify(result.errors).slice(0, 500)}`);
  }
  const workflowPath = (file: string, leaf: string) =>
    `${api}/actions/workflows/${encodeURIComponent(file)}/${leaf}`;
  type Target = [workflow: string, ref: string, headSha: string, sinceMs?: number];
  type Dispatch = [workflow: string, ref: string, headSha: string, inputs: object, since?: number];
  async function findDispatchedRun(...[file, ref, sha, since = Date.now() - 300_000]: Target) {
    const search = `event=workflow_dispatch&branch=${encodeURIComponent(ref)}&head_sha=${sha}`;
    type Runs = { workflow_runs: { id: number; created_at: string; status: string }[] };
    const found = await request<Runs>("GET", workflowPath(file, `runs?${search}&per_page=20`));
    return found.workflow_runs.find(
      (run) => ACTIVE.includes(run.status) || Date.parse(run.created_at) >= since,
    )?.id;
  }
  const patch = (number: number, body: object) => request("PATCH", `${api}/pulls/${number}`, body);
  const tolerate =
    (status: number, text = `(${status})`) =>
    (error: unknown) => {
      if (!(error instanceof GitHubError)) throw error;
      if (error.status !== status && !error.message.includes(text)) throw error;
    };
  const remove = (path: string) => request("DELETE", path).catch(tolerate(404, "does not exist"));
  return {
    findDispatchedRun,
    async dispatchWorkflow(...[file, ref, sha, inputs, since]: Dispatch) {
      const existing = await findDispatchedRun(file, ref, sha, since);
      if (existing === undefined)
        await request("POST", workflowPath(file, "dispatches"), { ref, inputs });
      return existing;
    },
    rerunFailedJobs: (id: number) => request("POST", `${api}/actions/runs/${id}/rerun-failed-jobs`),
    cancelRun: (id: number) =>
      request("POST", `${api}/actions/runs/${id}/cancel`).catch(tolerate(409)),
    async pull(number: number): Promise<PullSnapshot> {
      const text = inRepo("$number:Int!", `pullRequest(number:$number){${FIELDS}}`);
      return snapshot((await query<{ pullRequest: Node }>(text, { number })).pullRequest);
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
      for (let page = 1, size = 100; size === 100; page++) {
        const found = await request<{ body: string }[]>("GET", `${path}?per_page=100&page=${page}`);
        if (found.some((comment) => comment.body.includes(marker))) return false;
        size = found.length;
      }
      await request("POST", path, { body: body.includes(marker) ? body : `${marker}\n${body}` });
      return true;
    },
    postStatus: (sha: string, status: Record<"state" | "context" | "description", string>) =>
      request("POST", `${api}/statuses/${sha}`, status, true),
    deleteBranch: (branch: string) =>
      remove(`${api}/git/refs/heads/${encodeURIComponent(branch).replaceAll("%2F", "/")}`),
  };
}
export type GitHub = ReturnType<typeof build>;
export const createGitHub: (options: Options) => GitHub = build;
