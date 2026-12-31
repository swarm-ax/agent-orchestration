// Durable state of the queue watch: one small JSON file per record, outside any session or checkout.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import process from "node:process";

import { pythonRegex } from "../parity/regex.ts";

export type Env = Readonly<Record<string, string | undefined>>;
export type Watch = {
  repo: string;
  pr: number;
  /** Empty until the service first reads the pull request. */
  head: string;
  thread: string;
  /** Lower-case queue labels; with none of them the pull request left the queue. */
  labels: string[];
  /** Command that explains a departure. */
  inspect: string;
  at: string;
};
export type Health = {
  pid: number;
  lastOkAt: string;
  activeWatches: number;
  consecutiveErrors: number;
  lastError: string;
  stopped: boolean;
};

const STALE_MS = 3 * 60_000;
const MAX_ERRORS = 3;
export const REPO_SLUG = pythonRegex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$");

export function stateDir(env: Env): string | undefined {
  const xdg = env["XDG_STATE_HOME"] ?? "";
  const home = env["HOME"] ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  return state === "" ? undefined : join(state, "agent-orchestration", "queue-watch");
}

const stem = (repo: string, pr: number): string => `${repo.replace("/", "__")}__${pr}`;
export const watchPath = (dir: string, repo: string, pr: number): string =>
  join(dir, "watches", `${stem(repo, pr)}.json`);
export const noticePath = (dir: string, repo: string, pr: number, head: string): string =>
  join(dir, "outbox", `${stem(repo, pr)}__${head}.json`);

export function writeRecord(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/** `undefined` for a missing or unreadable record: one bad file never stops the service. */
export function readRecord(path: string): unknown {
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
    typeof watch.repo === "string" &&
    REPO_SLUG.test(watch.repo) &&
    Number.isSafeInteger(watch.pr) &&
    typeof watch.head === "string" &&
    typeof watch.thread === "string" &&
    Array.isArray(watch.labels) &&
    typeof watch.inspect === "string" &&
    typeof watch.at === "string";
  return valid ? watch : undefined;
}

export function addWatch(dir: string, watch: Watch): void {
  writeRecord(watchPath(dir, watch.repo, watch.pr), watch);
}

export function removeWatch(dir: string, repo: string, pr: number): void {
  rmSync(watchPath(dir, repo, pr), { force: true });
}

export function readHealth(dir: string): Health | undefined {
  const value = readRecord(join(dir, "health.json"));
  if (typeof value !== "object" || value === null) return undefined;
  const health = value as Health;
  return typeof health.lastOkAt === "string" && typeof health.stopped === "boolean"
    ? health
    : undefined;
}

export function writeHealth(dir: string, health: Health): void {
  writeRecord(join(dir, "health.json"), health);
}

/** Why a service that should be running is not doing its job; a stopped or absent one is silent. */
export function healthProblem(health: Health | undefined, now: number): string | undefined {
  if (health === undefined || health.stopped) return undefined;
  if (health.consecutiveErrors >= MAX_ERRORS)
    return `${health.consecutiveErrors} failed checks in a row: ${health.lastError}`;
  if (now - Date.parse(health.lastOkAt) > STALE_MS)
    return `no successful check since ${health.lastOkAt}`;
  return undefined;
}
