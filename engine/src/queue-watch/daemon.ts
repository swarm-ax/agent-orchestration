// The long-running check: conditional reads of each watched repository's open pull requests, and a
// notice in the outbox for every watched one that closed, moved its head or left the queue.
// Delivering the outbox is a separate step, so a service without an adapter only records.
import { mkdirSync, rmSync, statSync, watch as watchFolder } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import type { Transport } from "./github.ts";
import {
  endWatch,
  HEARTBEAT_MS,
  listRecords,
  readWatch,
  serviceLock,
  tryLock,
  updateWatch,
  writeHealth,
  type Health,
  type Watch,
} from "./store.ts";

type Outcome = "merged" | "closed" | "head-changed" | "dequeued" | "unavailable";
type Pull = {
  number: number;
  head: string;
  open: boolean;
  merged: boolean;
  labels: string[];
  url: string;
};
export type Service = {
  dir: string;
  github: Transport;
  log: (line: string) => void;
  now: () => number;
};
type Session = {
  stopped: () => boolean;
  /** Last answer of each path, for its 304. */
  replies: Map<string, { etag: string; pulls: Pull[] }>;
  /** Watches whose pull request GitHub does not show, by watch id. */
  missing: Map<string, { since: number; retryAt: number; name: string }>;
  /** Requests that used quota since `hourStart`. */
  spent: number;
  hourStart: number;
};
type RawPull = {
  number: number;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  html_url: string;
  head: { sha: string };
  labels: { name: string }[];
};

const KEEP_MS = 7 * 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_DELAY_MS = 120_000;
/** Shortest time between checks, however often the folder changes. */
const MIN_GAP_MS = 1_000;
/** A fifth of GitHub's hourly quota, which the user's other tools share. */
const MAX_SPENT = 1_000;
const PAGE = 100;
const MAX_PAGES = 10;
const MISSING_RETRY_MS = 10 * 60_000;
const MISSING_END_MS = 24 * HOUR_MS;

/** A failure in our own words: only these reach the log and the health record. */
class CheckError extends Error {
  /** Set when the rest of the check must not run; the next one waits at least this long. */
  readonly pauseMs: number | undefined;
  constructor(message: string, pauseMs?: number) {
    super(message);
    this.pauseMs = pauseMs;
  }
}

function toCheckError(error: unknown): CheckError {
  if (error instanceof CheckError) return error;
  const code = (error as NodeJS.ErrnoException).code;
  return new CheckError(
    `unexpected failure (${typeof code === "string" ? code : "bad answer or state"})`,
  );
}

function parsePull(raw: RawPull): Pull {
  return {
    number: raw.number,
    head: raw.head.sha,
    open: raw.state === "open",
    merged: raw.merged === true || typeof raw.merged_at === "string",
    labels: raw.labels.map((label) => label.name.toLowerCase()),
    url: raw.html_url,
  };
}

function classify(pull: Pull, watch: Watch): Outcome | undefined {
  if (pull.merged) return "merged";
  if (!pull.open) return "closed";
  if (watch.head !== "" && pull.head !== watch.head) return "head-changed";
  const queued = watch.labels.some((label) => pull.labels.includes(label));
  return watch.labels.length > 0 && !queued ? "dequeued" : undefined;
}

/** One request at a time, inside the hourly budget. `undefined` for a 404. */
async function read(service: Service, session: Session, path: string): Promise<Pull[] | undefined> {
  if (session.stopped()) throw new CheckError("stopping", 0);
  if (service.now() - session.hourStart >= HOUR_MS) {
    session.hourStart = service.now();
    session.spent = 0;
  }
  if (session.spent >= MAX_SPENT)
    throw new CheckError(
      `used its ${MAX_SPENT} requests of this hour`,
      session.hourStart + HOUR_MS - service.now(),
    );
  const prior = session.replies.get(path);
  const reply = await service.github.get(path, prior?.etag ?? "");
  // An authenticated 304 costs no quota.
  if (reply.status === 304 && prior !== undefined) return prior.pulls;
  session.spent += 1;
  session.replies.delete(path);
  if (reply.status === 404) return undefined;
  if (reply.status !== 200) throw new CheckError(reply.error || "unusable answer", reply.pauseMs);
  const raw: unknown = JSON.parse(reply.body);
  const pulls = (Array.isArray(raw) ? (raw as RawPull[]) : [raw as RawPull]).map(parsePull);
  session.replies.set(path, { etag: reply.etag, pulls });
  return pulls;
}

/** Newest first, so it stops at the page that shows the last watched pull request. */
async function openPulls(
  service: Service,
  session: Session,
  repo: string,
  watches: Watch[],
): Promise<Map<number, Pull>> {
  const found = new Map<number, Pull>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const path = `/repos/${repo}/pulls?state=open&per_page=${PAGE}&page=${page}`;
    const pulls = (await read(service, session, path)) ?? [];
    for (const pull of pulls) found.set(pull.number, pull);
    if (pulls.length < PAGE || watches.every((watch) => found.has(watch.pr))) break;
  }
  return found;
}

function finish(service: Service, watch: Watch, outcome: Outcome, url: string): void {
  const { id, repo, pr, head, thread, inspect } = watch;
  const detectedAt = new Date(service.now()).toISOString();
  const notice = { id, repo, pr, head, thread, outcome, url, inspect, detectedAt };
  if (endWatch(service.dir, watch, outcome === "merged" ? undefined : notice))
    service.log(`${outcome}: ${repo}#${pr}`);
}

async function check(
  service: Service,
  session: Session,
  watch: Watch,
  listed: Pull | undefined,
): Promise<void> {
  let pull = listed;
  if (pull === undefined || classify(pull, watch) !== undefined) {
    const missing = session.missing.get(watch.id);
    const now = service.now();
    if (missing !== undefined && now < missing.retryAt) return;
    // The list can be older than the watch, or longer than its pages: decide on a direct read.
    pull = (await read(service, session, `/repos/${watch.repo}/pulls/${watch.pr}`))?.[0];
    if (pull === undefined) {
      // A 404 can also be lost access, so it ends the watch only when it lasts.
      const since = missing?.since ?? now;
      const name = `${watch.repo}#${watch.pr}`;
      session.missing.set(watch.id, { since, retryAt: now + MISSING_RETRY_MS, name });
      if (now - since < MISSING_END_MS) return;
      finish(service, watch, "unavailable", "");
      session.missing.delete(watch.id);
      return;
    }
  }
  session.missing.delete(watch.id);
  const outcome = classify(pull, watch);
  const adopts = watch.head === "";
  if (adopts) watch.head = pull.head;
  if (outcome !== undefined) finish(service, watch, outcome, pull.url);
  else if (adopts) updateWatch(service.dir, watch);
}

const readWatches = (dir: string): Watch[] =>
  listRecords(join(dir, "watches")).flatMap((path) => {
    const watch = readWatch(path);
    return watch === undefined ? [] : [watch];
  });

/** One check of every watch. Returns the last failure; what can still be checked is. */
async function cycle(service: Service, session: Session): Promise<CheckError | undefined> {
  // A field, not a `let`: `note` sets it, which narrowing cannot see.
  const last: { failure: CheckError | undefined } = { failure: undefined };
  const note = (repo: string, error: unknown): CheckError => {
    const { message, pauseMs } = toCheckError(error);
    last.failure = new CheckError(`${repo}: ${message}`, pauseMs);
    return last.failure;
  };
  const watches = readWatches(service.dir);
  const repos = [...new Set(watches.map((watch) => watch.repo))];
  for (const path of session.replies.keys())
    if (!repos.some((repo) => path.startsWith(`/repos/${repo}/`))) session.replies.delete(path);
  for (const id of session.missing.keys())
    if (!watches.some((watch) => watch.id === id)) session.missing.delete(id);
  for (const repo of repos) {
    const mine = watches.filter((watch) => watch.repo === repo);
    let pulls: Map<number, Pull>;
    try {
      pulls = await openPulls(service, session, repo, mine);
    } catch (error) {
      if (note(repo, error).pauseMs !== undefined) return last.failure;
      continue;
    }
    for (const watch of mine)
      try {
        await check(service, session, watch, pulls.get(watch.pr));
      } catch (error) {
        if (note(repo, error).pauseMs !== undefined) return last.failure;
      }
  }
  for (const folder of ["outbox", "wait-exited"])
    for (const path of listRecords(join(service.dir, folder)))
      if (service.now() - statSync(path).mtimeMs > KEEP_MS) rmSync(path, { force: true });
  return last.failure;
}

/** Writes health when it changes, and a heartbeat while something is watched. */
function healthWriter(service: Service, health: Health): () => void {
  let written = "";
  let writtenAt = 0;
  return () => {
    const { activeWatches, consecutiveErrors, lastError, lastOkAt, stopped } = health;
    const errors = Math.min(consecutiveErrors, 3);
    const state = JSON.stringify([activeWatches, errors, lastError, lastOkAt === "", stopped]);
    const due = activeWatches > 0 && service.now() - writtenAt >= HEARTBEAT_MS;
    if (state === written && !due) return;
    writeHealth(service.dir, health);
    written = state;
    writtenAt = service.now();
  };
}

/** Checks on every change under `watches/` and, as the safety net, every `intervalMs`. */
export async function serve(service: Service, intervalMs: number, once: boolean): Promise<number> {
  const folder = join(service.dir, "watches");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // Longer than the instant in which `status` tests the same lock.
  const release = tryLock(serviceLock(service.dir), 1_000);
  if (release === undefined)
    throw new Error("queue-watch already runs; action: orch queue-watch status");
  // A field, not a `let`: the signal handler sets it, which narrowing cannot see.
  const signalled = { stop: false };
  const session: Session = {
    stopped: () => signalled.stop,
    replies: new Map(),
    missing: new Map(),
    spent: 0,
    hourStart: service.now(),
  };
  let changed = false;
  let wake = (_force: boolean): void => {};
  const stop = (): void => {
    signalled.stop = true;
    service.github.cancel();
    wake(true);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const watcher = watchFolder(folder, () => {
    changed = true;
    wake(false);
  });
  const nap = (ms: number, untilChange: boolean): Promise<void> =>
    new Promise<void>((resolve) => {
      if (session.stopped() || (untilChange && changed)) {
        resolve();
        return;
      }
      const timer = setTimeout(() => wake(true), ms);
      wake = (force) => {
        if (!force && !untilChange) return;
        wake = () => {};
        clearTimeout(timer);
        resolve();
      };
    });
  const health: Health = {
    pid: process.pid,
    startedAt: new Date(service.now()).toISOString(),
    lastOkAt: "",
    activeWatches: readWatches(service.dir).length,
    consecutiveErrors: 0,
    lastError: "",
    stopped: false,
    once,
  };
  const saveHealth = healthWriter(service, health);
  try {
    saveHealth();
    while (!session.stopped()) {
      changed = false;
      const failure = await cycle(service, session);
      if (session.stopped()) break;
      const [missing] = session.missing.values();
      const problem =
        missing === undefined
          ? ""
          : `${missing.name}: HTTP 404; action: check that gh can see it, or run orch queue-watch remove`;
      const error = failure?.message ?? problem;
      if (error === "") {
        health.consecutiveErrors = 0;
        health.lastOkAt = new Date(service.now()).toISOString();
      } else {
        health.consecutiveErrors += 1;
        if (failure !== undefined || error !== health.lastError) service.log(`error: ${error}`);
      }
      health.lastError = error;
      health.activeWatches = readWatches(service.dir).length;
      saveHealth();
      if (once) break;
      if (failure === undefined) {
        const gap = Math.min(MIN_GAP_MS, intervalMs);
        await nap(gap, false);
        await nap(intervalMs - gap, true);
      } else {
        // A folder change does not shorten this one: the failure would only repeat.
        const backoff = Math.min(intervalMs * 2 ** health.consecutiveErrors, MAX_DELAY_MS);
        await nap(Math.max(backoff, failure.pauseMs ?? 0), false);
      }
    }
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    watcher.close();
    health.stopped = true;
    saveHealth();
    release();
  }
  // Only a single check reports that it failed or was cut; a service told to stop stopped cleanly.
  return once && (health.consecutiveErrors > 0 || session.stopped()) ? 1 : 0;
}
