import { isSha } from "./git-ops.ts";
import { DEFAULT_CONFIG as CONFIG, type PullSnapshot } from "./types.ts";

type RestPull = Omit<PullSnapshot, "unresolvedThreadCount" | "requeueCount" | "queuedAt">;
type RestPullStatus = RestPull &
  ({ merged: true; mergeCommitSha: string } | { merged: false; mergeCommitSha: null });
type FailureComment = {
  pr: number;
  headSha: string;
  requestId: string;
  createdAt: string;
  reason: string;
  jobUrl: string;
  details: string[];
};
type Json = Record<string, unknown>;
type Threads = { nodes: { isResolved: boolean }[]; pageInfo: { hasNextPage: boolean } };
export type CheckRunSnapshot = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt?: string | null;
  completedAt: string | null;
  htmlUrl: string | null;
};
export type WorkflowRunSnapshot = {
  id: number;
  displayTitle: string;
  status: string;
  conclusion: string | null;
  event: string;
  createdAt: string;
  runStartedAt: string | null;
  updatedAt: string;
};
export type WorkflowJobSnapshot = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
};
export type MergedPullSnapshot = { number: number; mergedAt: string; createdAt: string };
export type RestWindow = { deadline: number; signal: AbortSignal };
type Api = {
  repo: string;
  getPage: (path: string, window?: RestWindow) => Promise<{ data: unknown; link: string | null }>;
  threads: (number: number) => Promise<Threads>;
};

const MAX_PAGES = 50;
const CREATED_CHUNK_MS = 48 * 3_600_000;
const CREATED_PAD_MS = 15 * 60_000;
const QUEUE_LABELS = [CONFIG.landLabel, CONFIG.urgentLabel];

function malformed(what: string): Error {
  return new Error(`GitHub returned malformed ${what}; action: retry the command`);
}
function object(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed(what);
  return value as Json;
}
function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw malformed(what);
  return value;
}
function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw malformed(what);
  return value;
}

function restPull(value: unknown, repo: string): RestPull & { baseSha: string } {
  const pull = object(value, "pull request");
  const head = object(pull["head"], "pull request head");
  const base = object(pull["base"], "pull request base");
  const source = head["repo"] ?? null;
  const name = source === null ? "" : text(object(source, "head repo")["full_name"], "head repo");
  const { number, state, draft } = pull;
  const headSha = text(head["sha"], "head sha");
  if (typeof number !== "number" || !Number.isSafeInteger(number)) throw malformed("pull number");
  if (state !== "open" && state !== "closed") throw malformed("pull request state");
  if (typeof draft !== "boolean" || !isSha(headSha)) throw malformed("pull request draft or head");
  return {
    number,
    title: text(pull["title"], "pull request title"),
    body: text(pull["body"] ?? "", "pull request body"),
    state: state === "open" ? "OPEN" : "CLOSED",
    isDraft: draft,
    isFork: name.toLowerCase() !== repo.toLowerCase(),
    baseSha: text(base["sha"] ?? "", "base sha"),
    headSha,
    headRef: text(head["ref"], "head ref"),
    baseRef: text(base["ref"], "base ref"),
    labels: list(pull["labels"], "labels").map((l) => text(object(l, "label")["name"], "label")),
  };
}

const FAILURE_MARKER = /^<!-- ao-land-failure: ([1-9]\d*):([0-9a-f]{40}):([\w.-]+) -->$/u;
const REMOVED = "Removed from the land queue: ";
const JOB = "Job:";

function isoTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const date =
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
  if (!date.test(value) || !Number.isFinite(Date.parse(value))) return false;
  return new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().startsWith(value.slice(0, 10));
}

function failureComment(value: unknown): FailureComment[] {
  const { user, body, created_at: createdAt } = object(value, "issue comment");
  if (
    user === null ||
    user === undefined ||
    object(user, "comment user")["type"] !== "Bot" ||
    !isoTime(createdAt)
  )
    return [];
  const content = text(body ?? "", "issue comment body");
  const lines = content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const marker = lines.find((line) => FAILURE_MARKER.test(line)) ?? "";
  const match = FAILURE_MARKER.exec(marker);
  if (match === null) return [];
  const [, pr, headSha = "", requestId = ""] = match;
  const jobIndex = lines.findLastIndex((line) => line.startsWith(JOB));
  const summary = lines.filter((line, index) => !FAILURE_MARKER.test(line) && index !== jobIndex);
  const main =
    summary.find((line) => line.startsWith(REMOVED)) ??
    summary.find((line) => line.startsWith("FAIL:")) ??
    summary.find((line) => !line.startsWith(JOB));
  if (main === undefined) return [];
  const mainIndex = summary.indexOf(main);
  return [
    {
      pr: Number(pr),
      headSha,
      requestId,
      createdAt,
      reason: main.startsWith(REMOVED) ? main.slice(REMOVED.length) : main,
      jobUrl: lines[jobIndex]?.slice(JOB.length).trim() ?? "",
      details: summary.filter((_, index) => index !== mainIndex),
    },
  ];
}

function queueTime(value: unknown): number | undefined {
  const event = object(value, "issue event");
  const { event: kind, label, created_at: date } = event;
  if (kind !== "labeled" || label === null || label === undefined) return undefined;
  const { name } = object(label, "event label");
  if (typeof name !== "string" || !QUEUE_LABELS.includes(name.toLowerCase()) || !isoTime(date))
    return undefined;
  return Date.parse(date);
}

function filled(value: unknown, what: string): string {
  const found = text(value, what);
  if (found === "") throw malformed(what);
  return found;
}

function positive(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw malformed(what);
  return value;
}
function time(value: unknown, what: string): string {
  if (!isoTime(value)) throw malformed(what);
  return value;
}
const optionalTime = (value: unknown, what: string) => (value === null ? null : time(value, what));
const outcome = (value: unknown, what: string) => (value === null ? null : filled(value, what));

function checkRun(value: unknown, headSha: string): CheckRunSnapshot {
  const run = object(value, "check run");
  const { conclusion, completed_at: completedAt, head_sha: sha } = run;
  const id = positive(run["id"], "check run id");
  if (sha !== undefined && sha !== headSha) throw malformed("check run head sha");
  const links = [run["html_url"], run["details_url"]];
  const url = links.map((link) => text(link ?? "", "check run url")).find(Boolean) ?? "";
  return {
    id,
    name: filled(run["name"], "check run name"),
    status: filled(run["status"], "check run status"),
    conclusion: outcome(conclusion, "check run conclusion"),
    startedAt: optionalTime(run["started_at"] ?? null, "check run start time"),
    completedAt: optionalTime(completedAt, "check run completion time"),
    htmlUrl: /^https?:\/\/[^\s\p{Cc}]+$/u.test(url) ? url : null,
  };
}

function workflowRun(value: unknown): WorkflowRunSnapshot {
  const run = object(value, "workflow run");
  return {
    id: positive(run["id"], "workflow run id"),
    displayTitle: text(run["display_title"], "workflow run title"),
    status: filled(run["status"], "workflow run status"),
    conclusion: outcome(run["conclusion"], "workflow run conclusion"),
    event: filled(run["event"], "workflow run event"),
    createdAt: time(run["created_at"], "workflow run creation time"),
    runStartedAt: optionalTime(run["run_started_at"] ?? null, "workflow run start time"),
    updatedAt: time(run["updated_at"], "workflow run update time"),
  };
}

function workflowJob(value: unknown): WorkflowJobSnapshot {
  const job = object(value, "workflow job");
  return {
    id: positive(job["id"], "workflow job id"),
    name: filled(job["name"], "workflow job name"),
    status: filled(job["status"], "workflow job status"),
    conclusion: outcome(job["conclusion"], "workflow job conclusion"),
    startedAt: optionalTime(job["started_at"], "workflow job start time"),
    completedAt: optionalTime(job["completed_at"], "workflow job completion time"),
  };
}

function closedPull(value: unknown) {
  const pull = object(value, "pull request");
  return {
    number: positive(pull["number"], "pull number"),
    mergedAt: optionalTime(pull["merged_at"], "pull request merge time"),
    createdAt: time(pull["created_at"], "pull request creation time"),
    updatedAt: time(pull["updated_at"], "pull request update time"),
  };
}

function createdRanges(sinceMs: number, untilMs: number): string[] {
  const iso = (ms: number) => new Date(ms).toISOString();
  let from = sinceMs - CREATED_PAD_MS;
  if (untilMs - sinceMs <= CREATED_CHUNK_MS) return [`>=${iso(from)}`];
  const ranges: string[] = [];
  for (; untilMs - from > CREATED_CHUNK_MS; from += CREATED_CHUNK_MS)
    ranges.push(`${iso(from)}..${iso(from + CREATED_CHUNK_MS)}`);
  return [...ranges, `${iso(from)}..${iso(untilMs)}`];
}

function nextPage(link: string | null): string | undefined {
  const target = /<([^<>]+)>;\s*rel="next"/u.exec(link ?? "")?.[1];
  if (target === undefined) return undefined;
  const url = URL.parse(target);
  if (url?.origin !== "https://api.github.com" || url.username !== "" || url.password !== "")
    throw malformed("pagination link");
  return url.pathname + url.search;
}

function build({ repo, getPage, threads }: Api) {
  const api = `/repos/${repo}`;
  const get = async (path: string, window?: RestWindow) => (await getPage(path, window)).data;
  async function pages(path: string, window?: RestWindow, followLinks = false): Promise<unknown[]> {
    const rows: unknown[] = [];
    let next: string | undefined = `${path}per_page=100&page=1`;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data, link } = await getPage(next, window);
      const found = list(data, "page");
      rows.push(...found);
      if (followLinks) next = nextPage(link);
      else next = found.length < 100 ? undefined : `${path}per_page=100&page=${page + 1}`;
      if (next === undefined) return rows;
    }
    throw new Error(`GitHub GET ${path} exceeded ${MAX_PAGES} pages`);
  }
  async function counted<T extends { id: number }>(
    path: string,
    what: string,
    key: string,
    parse: (row: unknown) => T,
  ) {
    const rows = new Map<number, T>();
    let seen = 0;
    let most = 0;
    const read = (exhausted: boolean) => ({
      rows: [...rows.values()],
      short: seen < most,
      exhausted,
    });
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = object(await get(`${path}${page}`), `${what} page`);
      const { total_count: total } = data;
      if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
        throw malformed(`${what} count`);
      const found = list(data[key], `${what}s`);
      for (const row of found.map(parse)) rows.set(row.id, row);
      seen += found.length;
      most = Math.max(most, total);
      if (found.length < 100 || seen >= most) return read(false);
    }
    return read(true);
  }
  async function every<T extends { id: number }>(
    path: string,
    what: string,
    key: string,
    parse: (row: unknown) => T,
  ): Promise<T[]> {
    const { rows, exhausted } = await counted(path, what, key, parse);
    if (exhausted) throw new Error(`GitHub GET ${path} exceeded ${MAX_PAGES} pages`);
    return rows;
  }
  return {
    async statusesRest(sha: string) {
      if (!isSha(sha)) throw malformed("status head sha");
      return (await pages(`${api}/commits/${sha}/statuses?`)).map((row) =>
        object(row, "commit status"),
      );
    },
    async pullRest(number: number) {
      const pull = restPull(await get(`${api}/pulls/${number}`), repo);
      if (pull.number !== number || !isSha(pull.baseSha))
        throw malformed("pull request number or base SHA");
      return pull;
    },
    async pullStatusRest(number: number, window?: RestWindow): Promise<RestPullStatus> {
      const raw = object(await get(`${api}/pulls/${number}`, window), "pull request");
      const pull = restPull(raw, repo);
      if (pull.number !== number) throw malformed("pull request number");
      const { merged, merge_commit_sha: sha } = raw;
      if (typeof merged !== "boolean" || (merged && pull.state === "OPEN"))
        throw malformed("pull request merged status");
      if (!merged) return { ...pull, merged, mergeCommitSha: null };
      const mergeCommitSha = text(sha, "merge commit sha");
      if (!isSha(mergeCommitSha)) throw malformed("merge commit sha");
      return { ...pull, merged, mergeCommitSha };
    },
    async failureCommentsRest(number: number, window?: RestWindow): Promise<FailureComment[]> {
      return (await pages(`${api}/issues/${number}/comments?`, window)).flatMap(failureComment);
    },
    async openPullsRest(): Promise<RestPull[]> {
      const rows = await pages(`${api}/pulls?state=open&`);
      return [
        ...new Map(rows.map((row) => restPull(row, repo)).map((p) => [p.number, p])).values(),
      ];
    },
    async queuedAtRest(number: number, window?: RestWindow): Promise<number> {
      const events = await pages(`${api}/issues/${number}/events?`, window, window !== undefined);
      const latest = Math.max(...events.flatMap((event) => queueTime(event) ?? []));
      return latest === -Infinity ? NaN : latest;
    },
    async unresolvedThreadCount(number: number): Promise<number> {
      const comments = await get(`${api}/pulls/${number}/comments?per_page=1`);
      if (list(comments, "review comments").length === 0) return 0;
      const { nodes, pageInfo } = await threads(number);
      const open = nodes.filter((thread) => !thread.isResolved).length;
      return open + Number(pageInfo.hasNextPage);
    },
    async checkRunsRest(headSha: string): Promise<CheckRunSnapshot[]> {
      if (!isSha(headSha)) throw malformed("check run head sha");
      const path = `${api}/commits/${headSha}/check-runs?per_page=100&page=`;
      return every(path, "check run", "check_runs", (run) => checkRun(run, headSha));
    },
    async workflowRunsRest(
      workflowFile: string,
      createdSinceIso: string,
      untilIso = new Date().toISOString(),
    ) {
      const file = encodeURIComponent(workflowFile);
      const runs = new Map<number, WorkflowRunSnapshot>();
      let truncated = false;
      for (const created of createdRanges(Date.parse(createdSinceIso), Date.parse(untilIso))) {
        const query = new URLSearchParams({ created, per_page: "100" });
        const path = `${api}/actions/workflows/${file}/runs?${query}&page=`;
        const found = await counted(path, "workflow run", "workflow_runs", workflowRun);
        for (const run of found.rows) runs.set(run.id, run);
        truncated ||= found.short || found.exhausted;
      }
      return { runs: [...runs.values()], truncated };
    },
    async latestPushRunsRest(workflowFile: string, page = 1): Promise<WorkflowRunSnapshot[]> {
      const path = `${api}/actions/workflows/${encodeURIComponent(workflowFile)}/runs`;
      const found = await get(`${path}?branch=main&event=push&per_page=30&page=${page}`);
      return list(object(found, "page")["workflow_runs"], "workflow runs").map(workflowRun);
    },
    async runJobsRest(runId: number, everyAttempt = false) {
      const filter = everyAttempt ? "filter=all&" : "";
      const path = `${api}/actions/runs/${runId}/jobs?${filter}per_page=100&page=`;
      return every(path, "workflow job", "jobs", workflowJob);
    },
    async mergedPullsSinceRest(sinceIso: string, baseBranch: string) {
      const base = encodeURIComponent(baseBranch);
      const path = `${api}/pulls?state=closed&base=${base}&sort=updated&direction=desc&per_page=100&page=`;
      const since = Date.parse(sinceIso);
      const merged = new Map<number, MergedPullSnapshot>();
      for (let page = 1; page <= MAX_PAGES; page++) {
        const found = list(await get(`${path}${page}`), "page").map(closedPull);
        for (const { number, mergedAt, createdAt } of found)
          if (mergedAt !== null && Date.parse(mergedAt) >= since)
            merged.set(number, { number, mergedAt, createdAt });
        const last = found.at(-1);
        if (found.length < 100 || last === undefined || Date.parse(last.updatedAt) < since)
          return [...merged.values()];
      }
      throw new Error(`GitHub GET ${path} exceeded ${MAX_PAGES} pages`);
    },
  };
}

export const restReads: (api: Api) => ReturnType<typeof build> = build;
