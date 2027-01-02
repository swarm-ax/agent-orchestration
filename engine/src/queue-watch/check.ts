import type { Reply, Transport } from "./github.ts";
import {
  adoptHead,
  endWatch,
  readRecords,
  readWatch,
  SHA,
  tidy,
  type Notice,
  type Watch,
} from "./store.ts";

const HOUR = 3_600_000;
const PAGE = 100;
const MAX_PAGES = 10;
const MISSING_RETRY = 10 * 60_000;
const FAILED = "queue watch check failed; action: check gh auth status and queue-watch status";
const UNREADABLE = "a queue watch record cannot be read; action: run queue-watch status";

type CheckWarning = { id: string; message: string };
const missingWarning = (watch: Watch, finalized: boolean): CheckWarning => ({
  id: finalized ? `${watch.id}:final` : watch.id,
  message: finalized
    ? `warning: queue-watch ${watch.repo}#${watch.pr} not found on GitHub after retry; marking unavailable; action: check gh auth status and PR access`
    : `warning: queue-watch ${watch.repo}#${watch.pr} not found on GitHub; retrying in ${MISSING_RETRY / 60_000}m before marking unavailable; action: check gh auth status and PR access, or run orch queue-watch remove ${watch.pr} --repo ${watch.repo}`,
});

type Pull = {
  number: number;
  state: "open" | "closed";
  head: { sha: string };
  labels: { name: string }[];
  html_url: string;
  merged?: boolean | undefined;
  merged_at?: string | null | undefined;
};
const stopped = (signal: AbortSignal): boolean => signal.aborted;
type Cached = { pulls: Pull[]; etag: string };
type Check = { error: string; warnings: CheckWarning[]; pauseMs: number; retry: boolean };

function isPull(value: unknown): value is Pull {
  if (typeof value !== "object" || value === null) return false;
  const pull = value as Partial<Pull>;
  return (
    Number.isSafeInteger(pull.number) &&
    (pull.state === "open" || pull.state === "closed") &&
    typeof pull.head?.sha === "string" &&
    SHA.test(pull.head.sha) &&
    Array.isArray(pull.labels) &&
    pull.labels.every((label: { name?: unknown } | null) => typeof label?.name === "string") &&
    typeof pull.html_url === "string" &&
    (pull.merged === undefined || typeof pull.merged === "boolean") &&
    (pull.merged_at === undefined || pull.merged_at === null || typeof pull.merged_at === "string")
  );
}

export function isRequeued(pull: Pull, notice: Notice): boolean {
  return (
    notice.outcome === "dequeued" &&
    pull.state === "open" &&
    pull.head.sha === notice.head &&
    hasQueueLabel(pull, notice.labels ?? [])
  );
}

function hasQueueLabel(pull: Pull, labels: readonly string[]): boolean {
  return pull.labels.some(({ name }) => labels.includes(name.toLowerCase()));
}

function outcome(pull: Pull, watch: Watch): string | undefined {
  if (pull.merged === true || typeof pull.merged_at === "string") return "merged";
  if (pull.state === "closed") return "closed";
  if (watch.head !== null && watch.head !== pull.head.sha) return "head-changed";
  const queued = hasQueueLabel(pull, watch.labels);
  return watch.labels.length > 0 && !queued ? "dequeued" : undefined;
}

const base = (repo: string) => `/repos/${repo}/pulls`;
const pagePath = (repo: string, page: number) =>
  `${base(repo)}?state=open&per_page=${PAGE}&page=${page}`;
export const pullDetailPath = (repo: string, pr: number): string => `${base(repo)}/${pr}`;

export function parsePulls(body: string, pr: number | undefined): Pull[] {
  const value: unknown = JSON.parse(body);
  const pulls: unknown[] = pr !== undefined ? [value] : Array.isArray(value) ? value : [null];
  if (!pulls.every(isPull) || (pr !== undefined && pulls[0]?.number !== pr))
    throw new Error(FAILED);
  // Keep only the fields the decision uses. The full GitHub records include descriptions.
  return pulls.map(({ number, state, head, labels, html_url, merged, merged_at }) => ({
    number,
    state,
    head: { sha: head.sha },
    labels: labels.map(({ name }) => ({ name })),
    html_url,
    merged,
    merged_at,
  }));
}

type Reader = {
  cache: Map<string, Cached>;
  pause(): number;
  get(
    path: string,
    pr: number | undefined,
    signal: AbortSignal,
  ): Promise<Pull[] | null | undefined>;
  request(path: string, etag: string, signal?: AbortSignal): Promise<Reply | undefined>;
};

export function requestState(github: Transport, now: () => number): Reader {
  const cache = new Map<string, Cached>();
  let until = 0;
  let hourStart = now();
  let spent = 0;
  const pause = () => Math.max(0, until - now());
  const request = async (path: string, etag: string, signal?: AbortSignal) => {
    if ((signal !== undefined && stopped(signal)) || pause() > 0) return undefined;
    if (now() - hourStart >= HOUR) {
      hourStart = now();
      spent = 0;
    }
    if (spent >= 1000) {
      until = hourStart + HOUR;
      return undefined;
    }
    const response = await github.get(path, etag);
    until = response.pauseMs === undefined ? 0 : now() + Math.max(response.pauseMs, 1000);
    if (response.status !== 304) spent++;
    return signal !== undefined && stopped(signal) ? undefined : response;
  };
  const get = async (path: string, pr: number | undefined, signal: AbortSignal) => {
    const prior = cache.get(path);
    const response = await request(path, prior?.etag ?? "", signal);
    if (response === undefined) return undefined;
    if (response.status === 304 && prior !== undefined) {
      cache.set(path, { pulls: prior.pulls, etag: response.etag });
      return prior.pulls;
    }
    if (response.status === 404) return null;
    if (response.status !== 200) throw new Error(FAILED);
    const pulls = parsePulls(response.body, pr);
    cache.set(path, { pulls, etag: response.etag });
    return pulls;
  };
  return { cache, pause, get, request };
}

async function list(reader: Reader, repo: string, watches: Watch[], signal: AbortSignal) {
  const found = new Map<number, Pull>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const pulls = await reader.get(pagePath(repo, page), undefined, signal);
    if (pulls === null) return new Map<number, Pull>();
    if (pulls === undefined) break;
    for (const pull of pulls) found.set(pull.number, pull);
    if (pulls.length < PAGE || watches.every(({ pr }) => found.has(pr))) break;
  }
  return found;
}

function finish(dir: string, original: Watch, pull: Pull | undefined, now: number): boolean {
  let watch = original;
  if (watch.head === null && pull !== undefined) {
    const adopted = adoptHead(dir, watch, pull.head.sha, now);
    const current = readWatch(dir, watch);
    if (!adopted || current?.id !== watch.id || current.head !== pull.head.sha)
      return current !== null;
    watch = current;
  }
  const result = pull === undefined ? "unavailable" : outcome(pull, watch);
  if (result === undefined) return false;
  const notice = result === "merged" ? undefined : { outcome: result, url: pull?.html_url ?? "" };
  return !endWatch(dir, watch, notice, now) && readWatch(dir, watch) !== null;
}

/** An unreadable record is reported, and the watches in the other records are still checked. */
function byRepository(dir: string): { repos: Map<string, Watch[]>; error: string } {
  const repos = new Map<string, Watch[]>();
  let error = "";
  for (const { record, problem } of readRecords(dir)) {
    if (problem !== "") error = UNREADABLE;
    const watch = record?.watch;
    if (watch === undefined || watch === null) continue;
    const group = repos.get(watch.repo) ?? [];
    group.push(watch);
    repos.set(watch.repo, group);
  }
  return { repos, error };
}

export function createCheck(
  dir: string,
  github: Transport,
  now: () => number,
  reader = requestState(github, now),
) {
  const missing = new Map<string, number>();
  let tidyAt = Number.NEGATIVE_INFINITY;
  const inspect = async (
    watch: Watch,
    listed: Pull | undefined,
    signal: AbortSignal,
    result: Check,
  ) => {
    let pull = listed;
    if (pull === undefined || outcome(pull, watch) !== undefined) {
      const next = missing.get(watch.id);
      if (next !== undefined && now() < next) {
        result.warnings.push(missingWarning(watch, false));
        return;
      }
      const answer = await reader.get(pullDetailPath(watch.repo, watch.pr), watch.pr, signal);
      if (answer === undefined) return;
      pull = answer?.[0];
      if (pull === undefined) {
        if (next === undefined) {
          missing.set(watch.id, now() + MISSING_RETRY);
          result.warnings.push(missingWarning(watch, false));
          return;
        }
        result.warnings.push(missingWarning(watch, true));
      }
    }
    missing.delete(watch.id);
    if (!stopped(signal) && finish(dir, watch, pull, now())) result.retry = true;
  };
  return async (signal: AbortSignal, maintenanceOnly = false): Promise<Check> => {
    const result: Check = { error: "", warnings: [], pauseMs: reader.pause(), retry: false };
    if (stopped(signal)) return result;
    let unreadable = "";
    try {
      if (now() >= tidyAt) {
        tidy(dir, now());
        tidyAt = now() + HOUR;
      }
      if (maintenanceOnly || result.pauseMs > 0) return result;
      const { repos, error } = byRepository(dir);
      unreadable = error;
      const watches = [...repos.values()].flat();
      const ids = new Set(watches.map(({ id }) => id));
      const paths = new Set(watches.map(({ repo, pr }) => pullDetailPath(repo, pr)));
      for (const repo of repos.keys())
        for (let page = 1; page <= MAX_PAGES; page++) paths.add(pagePath(repo, page));
      for (const key of reader.cache.keys()) if (!paths.has(key)) reader.cache.delete(key);
      for (const key of missing.keys()) if (!ids.has(key)) missing.delete(key);
      for (const repo of repos.keys()) {
        const group = repos.get(repo) ?? [];
        if (stopped(signal) || reader.pause() > 0) break;
        const pulls = await list(reader, repo, group, signal).catch(() => undefined);
        if (pulls === undefined) {
          result.error = FAILED;
          continue;
        }
        for (const watch of group)
          await inspect(watch, pulls.get(watch.pr), signal, result).catch(() => {
            result.error = FAILED;
          });
      }
    } catch {
      result.error = FAILED;
    }
    // Both: a failing pull request must not hide the unreadable record, nor the reverse.
    result.error = [unreadable, result.error].filter(Boolean).join("; ");
    result.pauseMs = reader.pause();
    return result;
  };
}
