// The long-running check: conditional reads of each watched repository's open pull requests, and a
// notice in the outbox for every watched one that closed, moved its head or left the queue.
// Delivering the outbox is a separate step, so a service without an adapter only records.
import { mkdirSync, rmSync, statSync, watch as watchFolder, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import type { Get } from "./github.ts";
import {
  listRecords,
  noticePath,
  readRecord,
  readWatch,
  removeWatch,
  watchPath,
  writeHealth,
  writeRecord,
  type Health,
  type Watch,
} from "./store.ts";

type Outcome = "merged" | "closed" | "head-changed" | "dequeued";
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
  get: Get;
  log: (line: string) => void;
};
/** The last list of each repository, to answer a 304. */
type Session = Map<string, { etag: string; pulls: Pull[] }>;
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
const MAX_DELAY_MS = 120_000;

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

/** A 304 costs no quota on an authenticated request, so an idle queue is nearly free. */
async function openPulls(service: Service, session: Session, repo: string): Promise<Pull[]> {
  const prior = session.get(repo);
  const path = `/repos/${repo}/pulls?state=open&per_page=100`;
  const reply = await service.get(path, prior?.etag ?? "");
  if (reply.status === 304 && prior !== undefined) return prior.pulls;
  if (reply.status !== 200) throw new Error(`HTTP ${reply.status} for GET ${path}`);
  const pulls = (JSON.parse(reply.body) as RawPull[]).map(parsePull);
  session.set(repo, { etag: reply.etag, pulls });
  return pulls;
}

/** False once another process replaced or removed the watch this check read. */
const unchanged = (path: string, watch: Watch): boolean => readWatch(path)?.at === watch.at;

async function check(service: Service, watch: Watch, listed: Pull | undefined): Promise<void> {
  const path = watchPath(service.dir, watch.repo, watch.pr);
  let pull = listed;
  if (pull === undefined || classify(pull, watch) !== undefined) {
    // The list can be older than the watch, or longer than one page: decide on a direct read.
    const reply = await service.get(`/repos/${watch.repo}/pulls/${watch.pr}`, "");
    if (reply.status !== 200) {
      service.log(`dropped: ${watch.repo}#${watch.pr} does not exist`);
      removeWatch(service.dir, watch.repo, watch.pr);
      return;
    }
    pull = parsePull(JSON.parse(reply.body) as RawPull);
  }
  const outcome = classify(pull, watch);
  if (!unchanged(path, watch)) return;
  if (outcome === undefined) {
    if (watch.head === "") {
      watch.head = pull.head;
      writeRecord(path, watch);
    }
    return;
  }
  const head = watch.head === "" ? pull.head : watch.head;
  if (outcome !== "merged")
    writeRecord(noticePath(service.dir, watch.repo, watch.pr, head), {
      repo: watch.repo,
      pr: watch.pr,
      head,
      thread: watch.thread,
      outcome,
      url: pull.url,
      inspect: watch.inspect,
      detectedAt: new Date().toISOString(),
    });
  removeWatch(service.dir, watch.repo, watch.pr);
  service.log(`${outcome}: ${watch.repo}#${watch.pr}`);
}

const readWatches = (dir: string): Watch[] =>
  listRecords(join(dir, "watches")).flatMap((path) => {
    const watch = readWatch(path);
    return watch === undefined ? [] : [watch];
  });

/** One check of every watch. Returns the last failure; the other repositories are still checked. */
async function cycle(service: Service, session: Session): Promise<string> {
  let failure = "";
  const watches = readWatches(service.dir);
  for (const repo of new Set(watches.map((watch) => watch.repo))) {
    try {
      const pulls = await openPulls(service, session, repo);
      for (const watch of watches.filter((item) => item.repo === repo))
        await check(
          service,
          watch,
          pulls.find((pull) => pull.number === watch.pr),
        );
    } catch (error) {
      failure = `${repo}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  for (const folder of ["outbox", "wait-exited"])
    for (const path of listRecords(join(service.dir, folder)))
      if (Date.now() - statSync(path).mtimeMs > KEEP_MS) rmSync(path, { force: true });
  return failure;
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function takeLock(path: string): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
      return;
    } catch {
      const owner = Number(readRecord(path));
      if (alive(owner))
        throw new Error(
          `queue-watch already runs as pid ${owner}; action: orch queue-watch status (remove ${path} only if that process is something else)`,
        );
      rmSync(path, { force: true });
    }
  }
  throw new Error(`cannot take ${path}; action: check that its folder is writable and rerun`);
}

/** Checks on every change under `watches/` and, as the safety net, every `intervalMs`. */
export async function serve(service: Service, intervalMs: number, once: boolean): Promise<number> {
  const folder = join(service.dir, "watches");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = join(service.dir, "watch.lock");
  takeLock(lock);
  let changed = false;
  // A field, not a `let`: the signal handler sets it, which narrowing cannot see.
  const signalled: { stop: boolean } = { stop: false };
  let wake = (): void => {};
  const stop = (): void => {
    signalled.stop = true;
    wake();
  };
  if (!once) {
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  }
  const watcher = watchFolder(folder, () => {
    changed = true;
    wake();
  });
  const session: Session = new Map();
  const health: Health = {
    pid: process.pid,
    lastOkAt: new Date().toISOString(),
    activeWatches: 0,
    consecutiveErrors: 0,
    lastError: "",
    stopped: false,
  };
  try {
    while (!signalled.stop) {
      changed = false;
      const failure = await cycle(service, session);
      if (failure === "") {
        health.consecutiveErrors = 0;
        health.lastOkAt = new Date().toISOString();
      } else {
        health.consecutiveErrors += 1;
        service.log(`error: ${failure}`);
      }
      health.lastError = failure;
      health.activeWatches = readWatches(service.dir).length;
      writeHealth(service.dir, health);
      if (once) break;
      const delay = Math.min(intervalMs * 2 ** health.consecutiveErrors, MAX_DELAY_MS);
      await new Promise<void>((resolve) => {
        if (changed || signalled.stop) {
          resolve();
          return;
        }
        const timer = setTimeout(() => wake(), delay);
        wake = () => {
          wake = () => {};
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    watcher.close();
    health.stopped = true;
    writeHealth(service.dir, health);
    rmSync(lock, { force: true });
  }
  // Only a single check reports its failure; a service told to stop stopped cleanly.
  return once && health.consecutiveErrors > 0 ? 1 : 0;
}
