// Durable state of the queue watch: one JSON file per pull request, outside any session or checkout.
// Every change is one atomic write of that file, so no notice can be lost between two steps.
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { codeOf, replaceFile, syncDir } from "../installer/files.ts";
import { pythonRegex } from "../parity/regex.ts";
import { sqliteCode } from "../projection/sqlite.ts";
import { isActionableHold, isHoldTime, type NoticeDecision, type NoticeHold } from "./hold.ts";

export { stateDir, type Env } from "./state-dir.ts";
export type Registration = {
  repo: string;
  pr: number;
  /** `null` until the service first reads the pull request. */
  head: string | null;
  thread: string;
  /** Lower-case queue labels; with none of them the pull request left the queue. */
  labels: string[];
  /** Command that explains a departure. */
  inspect: string;
};
export type Watch = Registration & {
  /** New on every registration, so a check never acts on a watch that replaced the one it read. */
  id: string;
};
/** What the thread of a watch has to be told, under the id of that watch. */
export type Notice = {
  id: string;
  repo: string;
  pr: number;
  head: string | null;
  thread: string;
  outcome: string;
  url: string;
  inspect: string;
  detectedAt: string;
  /** The labels that were absent at dequeue. Older notices may omit them. */
  labels?: string[];
  held?: NoticeHold;
  /** An attempt was prepared and its acceptance has not been recorded. */
  sendIntent?: true;
};
export type PullRecord = {
  watch: Watch | null;
  pending: Notice[];
  delivered: { notice: Notice; deliveredAt: string }[];
};
/** `record` is absent, and `problem` says why, for a file that cannot be used. */
type Listed = { path: string; record: PullRecord | undefined; problem: string };

/** How long a delivered notice stays as history. */
const KEEP_MS = 7 * 86_400_000;
export const REPO_SLUG = pythonRegex(String.raw`^[A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,100}\Z`);
/** What `replaceFile` stages. No record has such a name: every one has a "~". */
const STAGED = pythonRegex(String.raw`^orch\.tmp\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z`);
export const SHA = pythonRegex(String.raw`^(?:[0-9a-f]{40}|[0-9a-f]{64})\Z`);

/** A kernel lock that ends with its holder, so a crash leaves nothing to recover. */
export function tryLock(
  path: string,
  waitMs: number,
  mode: "IMMEDIATE" | "EXCLUSIVE" = "IMMEDIATE",
): (() => void) | undefined {
  let db: DatabaseSync | undefined;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    db = new DatabaseSync(path);
    db.exec(`PRAGMA busy_timeout=${waitMs}`);
    db.exec(`BEGIN ${mode}`);
  } catch (error) {
    db?.close();
    if (sqliteCode(error) === 5) return undefined;
    throw new Error(
      `cannot lock ${path} (${(error as Error).message}); action: fix the permissions and the free space of its folder, or move that file to another one, then rerun`,
    );
  }
  const held = db;
  return () => held.close();
}

/** Serializes every change between the service and the commands. */
export class StateBusy extends Error {}

export function exclusively<T>(dir: string, step: () => T, waitMs = 5_000): T {
  const release = tryLock(join(dir, "state.lock"), waitMs);
  if (release === undefined) throw new StateBusy(`${dir} is busy; action: rerun`);
  try {
    return step();
  } finally {
    release();
  }
}

const folderOf = (dir: string): string => join(dir, "watches");
/** GitHub names ignore case, and "~" is in none, so no two pull requests share a file. */
const fileName = (repo: string, pr: number): string =>
  `${repo.toLowerCase().replace("/", "~")}~${pr}.json`;

export function recordPath(dir: string, repo: string, pr: number): string {
  if (!REPO_SLUG.test(repo) || !Number.isSafeInteger(pr) || pr < 1)
    throw new Error("not a valid pull request; action: pass a number and <owner/name>");
  return join(folderOf(dir), fileName(repo, pr));
}

const unusable = (path: string, reason: string): Error =>
  new Error(
    `cannot read ${path} (${reason}); action: fix its permissions or move it to another folder`,
  );
const unwritable = (path: string, error: unknown): Error =>
  new Error(
    `cannot write ${path} (${codeOf(error)}); action: check the permissions and the free space of its folder, then rerun`,
  );

const isText = (...values: unknown[]): boolean =>
  values.every((value) => typeof value === "string");
const isTime = (value: string): boolean => isText(value) && !Number.isNaN(Date.parse(value));
/** What a watch and its notice share. */
const isAbout = (name: string, value: Watch | Notice): boolean =>
  isText(value.id, value.repo, value.thread, value.inspect) &&
  REPO_SLUG.test(value.repo) &&
  Number.isSafeInteger(value.pr) &&
  fileName(value.repo, value.pr) === name &&
  (value.head === null || (isText(value.head) && SHA.test(value.head))) &&
  value.thread.trim() !== "";
const isWatch = (name: string, watch: Watch): boolean =>
  isAbout(name, watch) && Array.isArray(watch.labels) && isText(...watch.labels);
const validHold = (held: unknown): boolean =>
  held === undefined ||
  (typeof held === "object" &&
    held !== null &&
    "reason" in held &&
    isActionableHold(held.reason) &&
    "since" in held &&
    typeof held.since === "number" &&
    isHoldTime(held.since) &&
    Object.keys(held).length === 2);
const validSendIntent = (value: unknown): boolean => value === undefined || value === true;
const isNotice = (name: string, notice: Notice): boolean =>
  isAbout(name, notice) &&
  isText(notice.outcome, notice.url) &&
  isTime(notice.detectedAt) &&
  (notice.labels === undefined || (Array.isArray(notice.labels) && isText(...notice.labels))) &&
  validHold(notice.held) &&
  validSendIntent(notice.sendIntent);

const textOf = (record: PullRecord): string => `${JSON.stringify(record)}\n`;

/** Whether each id names one thing: what confirms a notice or ends a watch acts on that one only. */
function hasOwnIds({ watch, pending, delivered }: PullRecord): boolean {
  const ids = [...pending, ...delivered.map(({ notice }) => notice)].map(({ id }) => id);
  if (watch !== null) ids.push(watch.id);
  return new Set(ids).size === ids.length;
}

/** The record in `bytes`, or `undefined` when any part of it is not what the store writes. */
function parseRecord(name: string, bytes: Buffer): PullRecord | undefined {
  try {
    const record = JSON.parse(bytes.toString("utf8")) as PullRecord;
    const valid =
      (record.watch === null || isWatch(name, record.watch)) &&
      record.pending.every((notice) => isNotice(name, notice)) &&
      record.delivered.every((entry) => isNotice(name, entry.notice) && isTime(entry.deliveredAt));
    // The same bytes again, or the next write would lose what the reading changed or left out.
    return valid && hasOwnIds(record) && Buffer.from(textOf(record)).equals(bytes)
      ? record
      : undefined;
  } catch {
    return undefined;
  }
}

/** `undefined` only when there is no file: whatever else cannot be read is never taken as empty. */
export function readRecord(path: string): PullRecord | undefined {
  let bytes: Buffer | undefined;
  try {
    // Without waiting for the writer of a pipe.
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fd = openSync(path, flags);
    try {
      if (fstatSync(fd).isFile()) bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw unusable(path, codeOf(error));
  }
  if (bytes === undefined) throw unusable(path, "not a regular file");
  const record = parseRecord(basename(path), bytes);
  if (record === undefined) throw unusable(path, "not a queue-watch record");
  return record;
}

/** Reads the current identity after a compare-and-swap, without scanning other files. */
export function readWatch(dir: string, { repo, pr }: Watch): Watch | null {
  return readRecord(recordPath(dir, repo, pr))?.watch ?? null;
}

function readNames(dir: string): string[] {
  try {
    return readdirSync(folderOf(dir)).toSorted();
  } catch (error) {
    if (codeOf(error) === "ENOENT") return [];
    throw unusable(folderOf(dir), codeOf(error));
  }
}

/** Every record, and what is wrong with the ones that cannot be used. */
export function readRecords(dir: string): Listed[] {
  const listed: Listed[] = [];
  for (const name of readNames(dir).filter((file) => file.endsWith(".json"))) {
    const path = join(folderOf(dir), name);
    try {
      const record = readRecord(path);
      if (record !== undefined) listed.push({ path, record, problem: "" });
    } catch (error) {
      listed.push({ path, record: undefined, problem: (error as Error).message });
    }
  }
  return listed;
}

const isKept = (deliveredAt: string, now: number): boolean =>
  now - Date.parse(deliveredAt) <= KEEP_MS;

/** The only write: the whole record at once, or the removal of one with nothing left in it. */
export function save(path: string, record: PullRecord, now: number): void {
  record.delivered = record.delivered.filter((entry) => isKept(entry.deliveredAt, now));
  const folder = dirname(path);
  try {
    if (record.watch === null && record.pending.length + record.delivered.length === 0) {
      unlinkSync(path);
      syncDir(folder);
    } else {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      replaceFile(folder, basename(path), textOf(record));
    }
  } catch (error) {
    throw unwritable(path, error);
  }
}

/** Applies `step` to the record of a pull request; `false` from it leaves the file alone. */
function change(
  dir: string,
  repo: string,
  pr: number,
  now: number,
  step: (record: PullRecord) => boolean,
): boolean {
  const path = recordPath(dir, repo, pr);
  return exclusively(dir, () => {
    const record = readRecord(path) ?? { watch: null, pending: [], delivered: [] };
    if (!step(record)) return false;
    save(path, record, now);
    return true;
  });
}

/** Whether `held` is still what the caller read: a head that another reader set decides anew. */
const isAsRead = (held: Watch | null, read: Watch): held is Watch =>
  held !== null && held.id === read.id && held.head === read.head;

/** Puts `watch` in place. Its thread needs no notice about an earlier head any more. */
export function place(record: PullRecord, watch: Watch): void {
  record.watch = watch;
  record.pending = record.pending.filter(
    ({ thread, head }) =>
      thread !== watch.thread || head === null || watch.head === null || head === watch.head,
  );
}

export function newWatch(dir: string, wanted: Registration): Watch {
  const { pr, head, thread, labels, inspect } = wanted;
  const repo = wanted.repo.toLowerCase();
  const watch: Watch = { id: randomUUID(), repo, pr, head, thread, labels, inspect };
  if (!isWatch(basename(recordPath(dir, repo, pr)), watch))
    throw new Error("not a valid watch; action: pass a full commit SHA and a thread");
  return watch;
}

/** Registers a pull request, instead of any earlier watch of it. */
export function addWatch(dir: string, wanted: Registration, now: number): Watch {
  const watch = newWatch(dir, wanted);
  change(dir, watch.repo, watch.pr, now, (record) => {
    place(record, watch);
    return true;
  });
  return watch;
}

/** Sets the head of a watch without one. `false` when it has one now, or another replaced it. */
export function adoptHead(dir: string, watch: Watch, head: string, now: number): boolean {
  if (!SHA.test(head)) throw new Error("not a valid head; action: pass a full commit SHA");
  return change(dir, watch.repo, watch.pr, now, (record) => {
    const held = record.watch;
    if (!isAsRead(held, watch) || held.head !== null) return false;
    held.head = head;
    place(record, held);
    return true;
  });
}

/** Cancels the watch of a pull request and every notice of it still to deliver. */
export const removeWatch = (dir: string, repo: string, pr: number, now: number): boolean =>
  change(dir, repo, pr, now, (record) => {
    if (record.watch === null && record.pending.length === 0) return false;
    record.watch = null;
    record.pending = [];
    return true;
  });

/** Ends a watch, with a notice unless `result` is `undefined`. `false` when it is not as read. */
export function endWatch(
  dir: string,
  watch: Watch,
  result: { outcome: string; url: string } | undefined,
  now: number,
): boolean {
  return change(dir, watch.repo, watch.pr, now, (record) => {
    const held = record.watch;
    if (!isAsRead(held, watch)) return false;
    record.watch = null;
    if (result !== undefined) {
      const { id, repo, pr, head, thread, inspect } = held;
      const { outcome, url } = result;
      const detectedAt = new Date(now).toISOString();
      const notice: Notice = { id, repo, pr, head, thread, outcome, url, inspect, detectedAt };
      if (outcome === "dequeued") notice.labels = held.labels;
      record.pending.push(notice);
    }
    return true;
  });
}

/**
 * Delivery evaluation records an actionable hold, or clears its prior observation.
 * The pending identity and observation must still match what the evaluator read.
 * @public
 */
export function setNoticeHold(
  dir: string,
  notice: Notice,
  decision: NoticeDecision,
  now: number,
): boolean {
  const reason =
    decision.action === "hold" && isActionableHold(decision.reason) ? decision.reason : undefined;
  return change(dir, notice.repo, notice.pr, now, (record) => {
    const pending = record.pending.find(({ id }) => id === notice.id);
    if (pending === undefined) return false;
    const prior = pending.held;
    if (prior?.reason !== notice.held?.reason || prior?.since !== notice.held?.since) return false;
    if (reason === prior?.reason) return false;
    if (reason === undefined) delete pending.held;
    else {
      const since = prior?.since ?? now;
      if (!isHoldTime(since)) throw new Error("invalid hold time; action: check the host clock");
      pending.held = { reason, since };
    }
    return true;
  });
}

/** Drops only the observed pending notice, without recording a delivery. */
export const dropNotice = (dir: string, notice: Notice, now: number): boolean =>
  change(dir, notice.repo, notice.pr, now, (record) => {
    const pending = record.pending.filter(({ id }) => id !== notice.id);
    if (pending.length === record.pending.length) return false;
    record.pending = pending;
    return true;
  });

/** Retire a confirmed dequeue only if the next visit can be watched in the same write. */
export function restoreRequeuedWatch(dir: string, notice: Notice, now: number): boolean {
  const path = recordPath(dir, notice.repo, notice.pr);
  return exclusively(dir, () => {
    const record = readRecord(path);
    const pending = record?.pending.find(({ id }) => id === notice.id);
    if (record === undefined || pending === undefined) return true;
    const { head, labels } = pending;
    if (record.watch !== null || head === null || labels === undefined || labels.length === 0)
      return false;
    record.watch = newWatch(dir, { ...pending, head, labels });
    record.pending = record.pending.filter(({ id }) => id !== pending.id);
    save(path, record, now);
    return true;
  });
}

/** To call after the delivery: a crash in between repeats the notice. `false` when it is gone. */
export const markDelivered = (dir: string, notice: Notice, now: number): boolean =>
  change(dir, notice.repo, notice.pr, now, (record) => {
    const sent = record.pending.find(({ id }) => id === notice.id);
    if (sent === undefined) return false;
    record.pending = record.pending.filter(({ id }) => id !== notice.id);
    delete sent.held;
    delete sent.sendIntent;
    record.delivered.push({ notice: sent, deliveredAt: new Date(now).toISOString() });
    return true;
  });

/** For the start of the service and now and then: clears half-written files and expired history. */
export function tidy(dir: string, now: number): void {
  exclusively(dir, () => {
    // Nobody writes while this holds the lock, so every staged file is a leftover.
    for (const name of readNames(dir).filter((file) => STAGED.test(file))) {
      const path = join(folderOf(dir), name);
      try {
        unlinkSync(path);
      } catch (error) {
        throw unwritable(path, error);
      }
    }
    for (const { path, record } of readRecords(dir))
      if (record?.delivered.some((entry) => !isKept(entry.deliveredAt, now)) === true)
        save(path, record, now);
  });
}
