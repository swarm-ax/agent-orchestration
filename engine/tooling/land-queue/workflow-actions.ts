import { isBackoffWakeTitle } from "./types.ts";

type Match = { batchId?: string; headSha?: string; sinceMs?: number; dispatchedAtMs?: number };
// `confirm` rejects to stop the dispatch; no dispatch is sent after `deadline`.
type Dispatch = Match & { deadline?: number; confirm?: () => Promise<void> };
type Run = Record<"created_at" | "head_sha", string> &
  Partial<Record<"display_title" | "name" | "status", string>> & { id: number };
type RunJobSummary = { id: number; name: string; status: string; conclusion: string | null };
type ActiveBatchRun = { id: number; status: string };
type WorkflowApi = {
  api: string;
  now: () => number;
  request: <T>(verb: string, path: string, body?: object, retry?: boolean) => Promise<T>;
  getPage: (path: string) => Promise<{ data: unknown; link: string | null }>;
  optional: <T>(path: string) => Promise<T | undefined>;
  search: <T>(path: string, match: (row: T) => boolean, cap: number) => Promise<T | undefined>;
  isConflict: (error: unknown) => boolean;
};

const UNSTARTED = ["queued", "pending", "waiting", "requested"];
const MAX_JOB_PAGES = 50;
const MAX_RUN_PAGES = 5;

const malformed = (what: string) =>
  new Error(`GitHub returned malformed ${what}; action: retry the command`);

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed(what);
  return value as Record<string, unknown>;
}

function asNonNegativeInt(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw malformed(what);
  return value;
}

function asFilled(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw malformed(what);
  return value;
}

function parseJob(value: unknown): RunJobSummary {
  const row = asObject(value, "workflow job");
  const id = asNonNegativeInt(row["id"], "workflow job id");
  if (id < 1) throw malformed("workflow job id");
  const conclusion = row["conclusion"];
  if (conclusion !== null && (typeof conclusion !== "string" || conclusion === ""))
    throw malformed("workflow job conclusion");
  return {
    id,
    name: asFilled(row["name"], "workflow job name"),
    status: asFilled(row["status"], "workflow job status"),
    conclusion,
  };
}

function nextPage(link: string | null): string | undefined {
  const target = /<([^<>]+)>;\s*rel="next"/u.exec(link ?? "")?.[1];
  if (target === undefined) return undefined;
  const url = URL.parse(target);
  if (url?.origin !== "https://api.github.com" || url.username !== "" || url.password !== "")
    throw malformed("pagination link");
  return url.pathname + url.search;
}

function matchesBatchRunTitle(title: string | undefined, batchId: string): boolean {
  if (title === undefined || isBackoffWakeTitle(title)) return false;
  const tokens = title.trim().split(/\s+/u);
  return tokens.length === 2 && tokens[0] === "ao-land-queue" && tokens[1] === batchId;
}

function build({ api, now, request, getPage, optional, search, isConflict }: WorkflowApi) {
  const workflowPath = (file: string, leaf: string) =>
    `${api}/actions/workflows/${encodeURIComponent(file)}/${leaf}`;

  async function findDispatchedRun(file: string, ref: string, match: Match) {
    const { batchId, headSha, sinceMs = now() - 300_000 } = match;
    const since = Math.floor(sinceMs / 1000) * 1000;
    const created = `>=${new Date(since).toISOString()}`;
    const filters = new URLSearchParams({ event: "workflow_dispatch", branch: ref, created });
    const named = (title: string) => title.trim().split(/\s+/u).filter(Boolean);
    const matches = (run: Run) =>
      Date.parse(run.created_at) >= since &&
      (batchId === undefined
        ? run.head_sha === headSha
        : named(run.display_title ?? run.name ?? "").includes(batchId));
    return (await search(workflowPath(file, `runs?${filters}&`), matches, MAX_RUN_PAGES))?.id;
  }

  async function findActiveBatchRuns(
    file: string,
    ref: string,
    match: { batchId: string; sinceMs?: number },
  ): Promise<{ runs: ActiveBatchRun[]; complete: boolean }> {
    const { batchId, sinceMs = now() - 300_000 } = match;
    const since = Math.floor(sinceMs / 1000) * 1000;
    const created = `>=${new Date(since).toISOString()}`;
    const filters = new URLSearchParams({ event: "workflow_dispatch", branch: ref, created });
    const path = workflowPath(file, `runs?${filters}&`);
    const matched = new Map<number, ActiveBatchRun>();
    const visited = new Set<number>();
    let seen = 0;
    let most = 0;
    let hasTotal = false;
    for (let page = 1; page <= MAX_RUN_PAGES; page++) {
      const body = asObject(await request("GET", `${path}per_page=100&page=${page}`), "run page");
      if (body["total_count"] !== undefined) {
        most = Math.max(most, asNonNegativeInt(body["total_count"], "workflow run count"));
        hasTotal = true;
      }
      const rows = body["workflow_runs"];
      if (!Array.isArray(rows)) throw malformed("workflow runs");
      seen += rows.length;
      for (const raw of rows) {
        const item = asObject(raw, "workflow run");
        const id = asNonNegativeInt(item["id"], "workflow run id");
        if (id < 1) throw malformed("workflow run id");
        visited.add(id);
        const createdAt = typeof item["created_at"] === "string" ? item["created_at"] : "";
        const title =
          typeof item["display_title"] === "string"
            ? item["display_title"]
            : typeof item["name"] === "string"
              ? item["name"]
              : undefined;
        if (Date.parse(createdAt) >= since && matchesBatchRunTitle(title, batchId)) {
          const status =
            typeof item["status"] === "string" && item["status"] !== ""
              ? item["status"]
              : "unknown";
          matched.set(id, { id, status });
        }
      }
      if (rows.length < 100 || (hasTotal && seen >= most && visited.size >= most))
        return {
          runs: [...matched.values()],
          complete: !hasTotal || (seen >= most && visited.size >= most),
        };
    }
    return { runs: [...matched.values()], complete: false };
  }

  async function wakeWorkflow(
    file: string,
    ref: string,
    options?: { ignoreRunIds?: ReadonlySet<number> },
  ): Promise<"waiting" | "dispatched"> {
    const ignore = options?.ignoreRunIds;
    const path = `${workflowPath(file, "runs")}?branch=${encodeURIComponent(ref)}&per_page=20`;
    const { workflow_runs } = await request<{
      workflow_runs: { id?: number; status: string; display_title?: string }[];
    }>("GET", path);
    if (
      workflow_runs.some(
        ({ id, status, display_title }) =>
          (id === undefined || ignore?.has(id) !== true) &&
          UNSTARTED.includes(status) &&
          !isBackoffWakeTitle(display_title),
      )
    )
      return "waiting";
    await request("POST", workflowPath(file, "dispatches"), { ref });
    return "dispatched";
  }

  async function runJobsCompleteRest(
    runId: number,
  ): Promise<{ jobs: RunJobSummary[]; complete: boolean }> {
    const base = `${api}/actions/runs/${runId}/jobs?per_page=100&page=`;
    const rows = new Map<number, RunJobSummary>();
    let seen = 0;
    let most = 0;
    let nextPath = `${base}1`;
    for (let page = 1; page <= MAX_JOB_PAGES; page++) {
      const { data, link } = await getPage(nextPath);
      const body = asObject(data, "workflow job page");
      const total = asNonNegativeInt(body["total_count"], "workflow job count");
      const items = body["jobs"];
      if (!Array.isArray(items)) throw malformed("workflow jobs");
      for (const item of items) {
        const parsed = parseJob(item);
        rows.set(parsed.id, parsed);
      }
      seen += items.length;
      most = Math.max(most, total);
      const linked = nextPage(link);
      if (linked !== undefined) nextPath = linked;
      else if (seen >= most && rows.size >= most)
        return { jobs: [...rows.values()], complete: true };
      else if (items.length === 100) nextPath = `${base}${page + 1}`;
      else return { jobs: [...rows.values()], complete: rows.size >= most && seen >= most };
    }
    return { jobs: [...rows.values()], complete: false };
  }

  return {
    findDispatchedRun,
    findActiveBatchRuns,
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
      const status = asFilled(run["status"], "workflow run");
      const conclusion = typeof run["conclusion"] === "string" ? run["conclusion"] : null;
      return {
        id: typeof run["id"] === "number" ? run["id"] : id,
        status,
        conclusion,
      };
    },
    runJobsCompleteRest,
    async cancelRun(id: number): Promise<"cancelled" | "conflict"> {
      try {
        await request("POST", `${api}/actions/runs/${id}/cancel`);
        return "cancelled";
      } catch (error) {
        if (isConflict(error)) return "conflict";
        throw error;
      }
    },
  };
}

export const workflowActions: (api: WorkflowApi) => ReturnType<typeof build> = build;
