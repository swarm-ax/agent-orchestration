// Durable state of the queue watch: one small JSON file per record, outside any session or checkout.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

import { pythonRegex } from "../parity/regex.ts";
import { sqliteCode } from "../projection/sqlite.ts";

export type Env = Readonly<Record<string, string | undefined>>;
export type Watch = {
  /** New on every registration, so a check never acts on a watch that replaced the one it read. */
  id: string;
  repo: string;
  pr: number;
  /** Empty until the service first reads the pull request. */
  head: string;
  thread: string;
  /** Lower-case queue labels; with none of them the pull request left the queue. */
  labels: string[];
  /** Command that explains a departure. */
  inspect: string;
};
export type Health = {
  pid: number;
  startedAt: string;
  /** Empty until a check succeeds. */
  lastOkAt: string;
  activeWatches: number;
  consecutiveErrors: number;
  lastError: string;
  stopped: boolean;
};

/** Longest time between two health writes while something is watched. */
export const HEARTBEAT_MS = 5 * 60_000;
// Two missed heartbeats. Design v3 said 3 minutes, which needs a disk write in every check.
const STALE_MS = 12 * 60_000;
const IN_USE_MS = 86_400_000;
const MAX_ERRORS = 3;
export const REPO_SLUG = pythonRegex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$");
export const SHA = pythonRegex("^(?:[0-9a-f]{40}|[0-9a-f]{64})$");
const ID = pythonRegex("^[0-9a-z-]+$");

export function stateDir(env: Env): string | undefined {
  const xdg = env["XDG_STATE_HOME"] ?? "";
  const home = env["HOME"] ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  return state === "" ? undefined : join(state, "agent-orchestration", "queue-watch");
}

/** A kernel lock that ends with its holder, so a crash leaves nothing to recover. */
export function tryLock(path: string, waitMs: number): (() => void) | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=${waitMs}`);
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    if (sqliteCode(error) === 5) return undefined;
    throw error;
  }
  return () => db.close();
}

/** Serializes every change of a watch between the service and the commands. */
function exclusively<T>(dir: string, step: () => T): T {
  const release = tryLock(join(dir, "state.lock"), 5_000);
  if (release === undefined) throw new Error(`${dir} is busy; action: rerun`);
  try {
    return step();
  } finally {
    release();
  }
}

const stem = (repo: string, pr: number): string => `${repo.replace("/", "__")}__${pr}`;
export const watchPath = (dir: string, repo: string, pr: number): string =>
  join(dir, "watches", `${stem(repo, pr)}.json`);

export function writeRecord(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/** `undefined` for a missing or unreadable record: one bad file never stops the service. */
function readRecord(path: string): unknown {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value;
  } catch {
    return undefined;
  }
}

export function listRecords(folder: string): string[] {
  try {
    return readdirSync(folder)
      .filter((name) => name.endsWith(".json"))
      .map((name) => join(folder, name));
  } catch {
    return [];
  }
}

export function readWatch(path: string): Watch | undefined {
  const value = readRecord(path);
  if (typeof value !== "object" || value === null) return undefined;
  const watch = value as Watch;
  const valid =
    typeof watch.id === "string" &&
    ID.test(watch.id) &&
    typeof watch.repo === "string" &&
    REPO_SLUG.test(watch.repo) &&
    Number.isSafeInteger(watch.pr) &&
    path.endsWith(`/${stem(watch.repo, watch.pr)}.json`) &&
    typeof watch.head === "string" &&
    (watch.head === "" || SHA.test(watch.head)) &&
    typeof watch.thread === "string" &&
    Array.isArray(watch.labels) &&
    watch.labels.every((label) => typeof label === "string") &&
    typeof watch.inspect === "string";
  return valid ? watch : undefined;
}

/** Returns the watch in place afterwards: the one already held when `keep` accepts it. */
export function addWatch(dir: string, watch: Watch, keep?: (held: Watch) => boolean): Watch {
  const path = watchPath(dir, watch.repo, watch.pr);
  return exclusively(dir, () => {
    const held = readWatch(path);
    if (held !== undefined && keep?.(held) === true) return held;
    writeRecord(path, watch);
    return watch;
  });
}

/** With a `thread`, removes only a watch of that thread. */
export function removeWatch(dir: string, repo: string, pr: number, thread?: string): void {
  const path = watchPath(dir, repo, pr);
  exclusively(dir, () => {
    if (thread === undefined || readWatch(path)?.thread === thread) rmSync(path, { force: true });
  });
}

/** Runs `step` unless another process replaced or removed the watch since it was read. */
function ifCurrent(dir: string, watch: Watch, step: (path: string) => void): boolean {
  const path = watchPath(dir, watch.repo, watch.pr);
  return exclusively(dir, () => {
    if (readWatch(path)?.id !== watch.id) return false;
    step(path);
    return true;
  });
}

export const updateWatch = (dir: string, watch: Watch): boolean =>
  ifCurrent(dir, watch, (path) => writeRecord(path, watch));

/** Ends a watch, with a notice to deliver unless it is `undefined`. */
export const endWatch = (dir: string, watch: Watch, notice: object | undefined): boolean =>
  ifCurrent(dir, watch, (path) => {
    // Named after the watch: a crash before the removal repeats the same file, not a second notice.
    if (notice !== undefined)
      writeRecord(join(dir, "outbox", `${stem(watch.repo, watch.pr)}__${watch.id}.json`), notice);
    rmSync(path, { force: true });
  });

const healthPath = (dir: string): string => join(dir, "health.json");
export const serviceLock = (dir: string): string => join(dir, "service.lock");

export function readHealth(dir: string): Health | undefined {
  const value = readRecord(healthPath(dir));
  if (typeof value !== "object" || value === null) return undefined;
  const health = value as Health;
  const valid =
    typeof health.startedAt === "string" &&
    typeof health.lastOkAt === "string" &&
    typeof health.activeWatches === "number" &&
    typeof health.consecutiveErrors === "number" &&
    typeof health.lastError === "string" &&
    typeof health.stopped === "boolean";
  return valid ? health : undefined;
}

export function writeHealth(dir: string, health: Health): void {
  writeRecord(healthPath(dir), health);
}

export function serviceRunning(dir: string): boolean {
  if (!existsSync(serviceLock(dir))) return false;
  const release = tryLock(serviceLock(dir), 0);
  release?.();
  return release === undefined;
}

/** Whether watches have a reader here: a service that runs, or did in the last day. */
export function serviceInUse(dir: string, now: number): boolean {
  if (serviceRunning(dir)) return true;
  const health = readHealth(dir);
  return health !== undefined && now - Date.parse(health.lastOkAt || health.startedAt) < IN_USE_MS;
}

/** Why a service that should be running is not doing its job; a stopped or absent one is silent. */
export function healthProblem(dir: string, now: number): string | undefined {
  const running = serviceRunning(dir);
  const health = readHealth(dir);
  if (health === undefined)
    return running || existsSync(healthPath(dir)) ? "its health record is unreadable" : undefined;
  if (!running) return health.stopped ? undefined : "it ended without stopping cleanly";
  if (health.consecutiveErrors >= MAX_ERRORS)
    return `${health.consecutiveErrors} failed checks in a row: ${health.lastError}`;
  // An idle service writes nothing, so only one with watches has to show recent success.
  const since = health.lastOkAt === "" ? health.startedAt : health.lastOkAt;
  if (health.activeWatches > 0 && !(now - Date.parse(since) <= STALE_MS))
    return `no successful check since ${since}`;
  return undefined;
}
