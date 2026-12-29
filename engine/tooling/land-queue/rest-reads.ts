import { isSha } from "./git-ops.ts";
import { DEFAULT_CONFIG as CONFIG, type PullSnapshot } from "./types.ts";

export type RestPull = Omit<PullSnapshot, "unresolvedThreadCount" | "requeueCount" | "queuedAt">;
type RestPullStatus = RestPull &
  ({ merged: true; mergeCommitSha: string } | { merged: false; mergeCommitSha: null });
type FailureComment = {
  pr: number;
  headSha: string;
  requestId: string;
  reason: string;
  jobUrl: string;
  details: string[];
};
type Json = Record<string, unknown>;
type Threads = { nodes: { isResolved: boolean }[]; pageInfo: { hasNextPage: boolean } };
type Api = {
  repo: string;
  get: (path: string) => Promise<unknown>;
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

function failureComment(value: unknown): FailureComment[] {
  const body = text(object(value, "issue comment")["body"], "issue comment body");
  const lines = body
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const marker = lines.find((line) => FAILURE_MARKER.test(line)) ?? "";
  const match = FAILURE_MARKER.exec(marker);
  if (match === null) return [];
  const [, pr, headSha = "", requestId = ""] = match;
  const summary = lines.filter((line) => !FAILURE_MARKER.test(line) && !line.startsWith(JOB));
  const main =
    summary.find((line) => line.startsWith(REMOVED)) ??
    summary.find((line) => line.startsWith("FAIL:")) ??
    summary[0];
  if (main === undefined) return [];
  const mainIndex = summary.indexOf(main);
  return [
    {
      pr: Number(pr),
      headSha,
      requestId,
      reason: main.startsWith(REMOVED) ? main.slice(REMOVED.length) : main,
      jobUrl:
        lines
          .find((line) => line.startsWith(JOB))
          ?.slice(JOB.length)
          .trim() ?? "",
      details: summary.filter((_, index) => index !== mainIndex),
    },
  ];
}

function queueTime(value: unknown): number | undefined {
  const event = object(value, "issue event");
  if (event["event"] !== "labeled") return undefined;
  const label = text(object(event["label"], "event label")["name"], "event label");
  if (!QUEUE_LABELS.includes(label.toLowerCase())) return undefined;
  return Date.parse(text(event["created_at"], "event time"));
}

type RestReads = {
  pullRest(number: number): Promise<RestPull>;
  pullStatusRest(number: number): Promise<RestPullStatus>;
  failureCommentsRest(number: number): Promise<FailureComment[]>;
  openPullsRest(): Promise<RestPull[]>;
  queuedAtRest(number: number): Promise<number>;
  unresolvedThreadCount(number: number): Promise<number>;
};

export function restReads({ repo, get, threads }: Api): RestReads {
  const api = `/repos/${repo}`;
  async function pages(path: string): Promise<unknown[]> {
    const rows: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const found = list(await get(`${path}per_page=100&page=${page}`), "page");
      rows.push(...found);
      if (found.length < 100) return rows;
    }
    throw new Error(`GitHub GET ${path} exceeded ${MAX_PAGES} pages`);
  }
  return {
    async pullRest(number: number): Promise<RestPull> {
      const pull = restPull(await get(`${api}/pulls/${number}`), repo);
      if (pull.number !== number) throw malformed("pull request number");
      return pull;
    },
    async pullStatusRest(number: number): Promise<RestPullStatus> {
      const raw = object(await get(`${api}/pulls/${number}`), "pull request");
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
    async failureCommentsRest(number: number): Promise<FailureComment[]> {
      return (await pages(`${api}/issues/${number}/comments?`)).flatMap(failureComment);
    },
    async openPullsRest(): Promise<RestPull[]> {
      const rows = await pages(`${api}/pulls?state=open&`);
      return [
        ...new Map(rows.map((row) => restPull(row, repo)).map((p) => [p.number, p])).values(),
      ];
    },
    async queuedAtRest(number: number): Promise<number> {
      const events = await pages(`${api}/issues/${number}/events?`);
      return events.map(queueTime).findLast((time) => time !== undefined) ?? NaN;
    },
    async unresolvedThreadCount(number: number): Promise<number> {
      const comments = await get(`${api}/pulls/${number}/comments?per_page=1`);
      if (list(comments, "review comments").length === 0) return 0;
      const { nodes, pageInfo } = await threads(number);
      const open = nodes.filter((thread) => !thread.isResolved).length;
      return open + Number(pageInfo.hasNextPage);
    },
  };
}
