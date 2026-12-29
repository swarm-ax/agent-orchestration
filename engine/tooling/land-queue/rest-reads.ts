import { isSha } from "./git-ops.ts";
import { DEFAULT_CONFIG as CONFIG, type PullSnapshot } from "./types.ts";

export type RestPull = Omit<PullSnapshot, "unresolvedThreadCount" | "requeueCount" | "queuedAt">;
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

function queueTime(value: unknown): number | undefined {
  const event = object(value, "issue event");
  if (event["event"] !== "labeled") return undefined;
  const label = text(object(event["label"], "event label")["name"], "event label");
  if (!QUEUE_LABELS.includes(label.toLowerCase())) return undefined;
  return Date.parse(text(event["created_at"], "event time"));
}

type RestReads = {
  pullRest(number: number): Promise<RestPull>;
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
