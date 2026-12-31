// Durable state of the queue watch: one small JSON file per record, outside any session or checkout.
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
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
/** How long a delivered notice stays as history. */
const KEEP_MS = 7 * 86_400_000;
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

/** GitHub names ignore case. */
const canonical = (repo: string): string => repo.toLowerCase();
/** "~" is in no repository name, so no two pull requests share a file. */
const stem = (repo: string, pr: number): string => `${canonical(repo).replace("/", "~")}~${pr}`;
const watchPath = (dir: string, repo: string, pr: number): string =>
  join(dir, "watches", `${stem(repo, pr)}.json`);

function writeRecord(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/** What `step` reads, or `absent` when there is nothing; any other failure is not an answer. */
function reading<T>(path: string, absent: T, step: () => T): T {
  try {
    return step();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ENOENT") return absent;
    throw new Error(`cannot read ${path} (${code}); action: check its permissions`);
  }
}

/** `undefined` for a missing or malformed record. */
function readRecord(path: string): unknown {
  const text = reading(path, "", () => readFileSync(path, "utf8"));
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

export const listRecords = (folder: string): string[] =>
  reading(folder, [], () => readdirSync(folder))
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(folder, name));

function heldWatch(path: string): Watch | undefined {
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

/** `undefined` also for a record that cannot be read: one bad file never stops the service. */
export function readWatch(path: string): Watch | undefined {
  try {
    return heldWatch(path);
  } catch {
    return undefined;
  }
}

/** Drops the undelivered notices of a pull request, or only the ones for `thread`. */
function dropNotices(dir: string, repo: string, pr: number, thread?: string): void {
  const prefix = `${stem(repo, pr)}~`;
  const isFor = (path: string): boolean =>
    (readRecord(path) as { thread?: unknown } | null | undefined)?.thread === thread;
  const paths = listRecords(join(dir, "outbox"))
    .filter((path) => basename(path).startsWith(prefix))
    .filter((path) => thread === undefined || isFor(path));
  for (const path of paths) rmSync(path, { force: true });
}

/** Replaces the wait for a pull request, and with it what its thread was not told yet. */
export function addWatch(dir: string, watch: Watch): void {
  exclusively(dir, () => {
    // First, so that a notice it cannot read leaves everything as it was.
    dropNotices(dir, watch.repo, watch.pr, watch.thread);
    writeRecord(watchPath(dir, watch.repo, watch.pr), { ...watch, repo: canonical(watch.repo) });
  });
}

/** Cancels the wait for a pull request, with every notice of it still to deliver. */
export function removeWatch(dir: string, repo: string, pr: number): void {
  exclusively(dir, () => {
    dropNotices(dir, repo, pr);
    rmSync(watchPath(dir, repo, pr), { force: true });
  });
}

/** Runs `step` unless another process replaced or removed the watch since it was read. */
function ifCurrent(dir: string, watch: Watch, step: (path: string) => void): boolean {
  const path = watchPath(dir, watch.repo, watch.pr);
  return exclusively(dir, () => {
    if (heldWatch(path)?.id !== watch.id) return false;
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
      writeRecord(join(dir, "outbox", `${stem(watch.repo, watch.pr)}~${watch.id}.json`), notice);
    rmSync(path, { force: true });
  });

/** Moves a notice to the history. `false` when its wait was cancelled or replaced meanwhile. */
export function markDelivered(dir: string, path: string, now: number): boolean {
  const target = join(dir, "delivered", basename(path));
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  return exclusively(dir, () => {
    try {
      // The file's time becomes the one of its delivery, which is what its age counts from.
      utimesSync(path, now / 1000, now / 1000);
      renameSync(path, target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  });
}

/** The only removal by age, and only of history: an undelivered notice never expires. */
export function pruneDelivered(dir: string, now: number): void {
  for (const path of listRecords(join(dir, "delivered")))
    if (now - statSync(path).mtimeMs > KEEP_MS) rmSync(path, { force: true });
}
