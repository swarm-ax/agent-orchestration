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
  completedAt: string | null;
  htmlUrl: string | null;
};
export type RestWindow = { deadline: number; signal: AbortSignal };
type Api = {
  repo: string;
  getPage: (path: string, window?: RestWindow) => Promise<{ data: unknown; link: string | null }>;
  threads: (number: number) => Promise<Threads>;
};

const MAX_PAGES = 50;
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

function restPull(value: unknown, repo: string): RestPull {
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

function checkRun(value: unknown, headSha: string): CheckRunSnapshot {
  const run = object(value, "check run");
  const { id, conclusion, completed_at: completedAt, head_sha: sha } = run;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
    throw malformed("check run id");
  if (sha !== undefined && sha !== headSha) throw malformed("check run head sha");
  if (completedAt !== null && !isoTime(completedAt)) throw malformed("check run completion time");
  const links = [run["html_url"], run["details_url"]];
  const url = links.map((link) => text(link ?? "", "check run url")).find(Boolean) ?? "";
  return {
    id,
    name: filled(run["name"], "check run name"),
    status: filled(run["status"], "check run status"),
    conclusion: conclusion === null ? null : filled(conclusion, "check run conclusion"),
    completedAt,
    htmlUrl: /^https?:\/\/[^\s\p{Cc}]+$/u.test(url) ? url : null,
  };
}

type RestReads = {
  pullRest(number: number): Promise<RestPull>;
  pullStatusRest(number: number, window?: RestWindow): Promise<RestPullStatus>;
  failureCommentsRest(number: number, window?: RestWindow): Promise<FailureComment[]>;
  openPullsRest(): Promise<RestPull[]>;
  queuedAtRest(number: number, window?: RestWindow): Promise<number>;
  unresolvedThreadCount(number: number): Promise<number>;
  checkRunsRest(headSha: string): Promise<CheckRunSnapshot[]>;
};

function nextPage(link: string | null): string | undefined {
  const target = /<([^<>]+)>;\s*rel="next"/u.exec(link ?? "")?.[1];
  if (target === undefined) return undefined;
  const url = URL.parse(target);
  if (url?.origin !== "https://api.github.com" || url.username !== "" || url.password !== "")
    throw malformed("pagination link");
  return url.pathname + url.search;
}

export function restReads({ repo, getPage, threads }: Api): RestReads {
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
  return {
    async pullRest(number: number): Promise<RestPull> {
      const pull = restPull(await get(`${api}/pulls/${number}`), repo);
      if (pull.number !== number) throw malformed("pull request number");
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
      const runs = new Map<number, CheckRunSnapshot>();
      let seen = 0;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const data = object(await get(`${path}${page}`), "check run page");
        const { total_count: total } = data;
        if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
          throw malformed("check run count");
        const found = list(data["check_runs"], "check runs");
        for (const run of found.map((row) => checkRun(row, headSha))) runs.set(run.id, run);
        seen += found.length;
        if (found.length < 100 || seen >= total) return [...runs.values()];
      }
      throw new Error(`GitHub GET ${path} exceeded ${MAX_PAGES} pages`);
    },
  };
}
