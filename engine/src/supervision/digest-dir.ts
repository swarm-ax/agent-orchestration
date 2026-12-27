// The digest rows of one plans dir (#615): the plan index (never written here), the snapshot, the
// claim state and the observer cursor, read from regular files only (never through a symlink, at
// most 64 MiB each), and the tick's alerts evaluated from them. `new` compares each exception's
// transition number with the dir's digest read mark, `.supervision.digest-read.json`, in the same
// cursor epoch; an exception without a number (not numbered yet, or the cursor is full) is always
// new. A mark from another epoch or version, or one that cannot be read (`null` included), shows
// everything as new with a note. A dir whose snapshot is absent, unreadable, stale or without one
// usable row, or whose cursor is absent or corrupt, keeps its mark as it is. assets.yaml may be a
// symlink to a regular file, the usual dotfiles layout that the tick follows too; a FIFO or any
// other file that is not regular is refused.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

import { readCursor, type Cursor } from "./cursor.ts";
import type { DigestRow } from "./digest.ts";
import { claimKey, evaluate } from "./evaluate.ts";
import { indexPlans } from "./plan-index.ts";
import { planLabel, readRegular } from "./plans.ts";
import { readSnapshot } from "./snapshot.ts";
import { SNAPSHOT, readClaims, readPlain, writeAtomic } from "./state.ts";
import { filled, own, parseInstant, type Instant } from "./text.ts";

const MARK = ".supervision.digest-read.json";
const MAX_BYTES = 64 * 1024 * 1024;

export interface Run {
  now: Instant;
  day: string;
  home: string;
  /** `--repo` or `--after`: compare with the mark's base and leave the mark alone. */
  drill: boolean;
  /** Twice `tick.timer_minutes`: an older snapshot is stale. */
  staleMs: number;
  maxChars: number;
  tick: Pick<Parameters<typeof evaluate>[0], "stall" | "statePrefixes">;
}

export interface Dir {
  rows: DigestRow[];
  notes: string[];
  plans: number;
  repos: string[];
  unobserved: number;
  cursor: Cursor;
  /** The mark's transition number in this epoch, and whether the mark restarted. */
  seen: number;
  reset: boolean;
  /** The stored mark, [base, seen]. */
  stored: [number, number] | null;
  /** The snapshot or the cursor cannot be used, so the mark stays as it is. */
  blind: boolean;
}

/** A regular file's text, undefined when it does not exist; links and oversized files throw. */
function readFile(path: string, max = MAX_BYTES): string | undefined {
  try {
    const read = readRegular(path, max);
    if ("skip" in read) throw new Error(read.skip);
    return read.bytes.toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** assets.yaml as a regular file (a link is followed to one), so a FIFO is refused, not waited on. */
export function assetBytes(file: string): Uint8Array | undefined {
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return undefined;
  }
  const text = readPlain(real);
  return text === undefined ? undefined : new TextEncoder().encode(text);
}

const dirRow = (kind: DigestRow["kind"], dir: string, access: boolean): DigestRow => ({
  kind,
  access,
  new: true,
  repo: null,
  plan: null,
  item: null,
  thread: null,
  owner: null,
  since: null,
  dir,
  n: null,
});

type Mark = { baseline: number; reset: boolean; stored: [number, number] | null };

const count = (value: number, max: number): boolean =>
  Number.isSafeInteger(value) && value >= 0 && value <= max;

/**
 * The baseline `new` compares with: the mark's `seen` for a plain read, its `base` (the baseline
 * of the last plain read) for `--repo` or `--after`, so a page keeps the ranks the plain read had.
 */
function mark(dir: string, run: Run, cursor: Cursor, persisted: boolean, notes: string[]): Mark {
  const kept: Mark = { baseline: 0, reset: cursor.reset, stored: null };
  let data: unknown;
  try {
    const text = readFile(join(dir, MARK), 4096);
    if (text === undefined) return kept;
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  const { v, epoch, base, seen } = (
    typeof data === "object" && data !== null ? data : {}
  ) as Record<string, unknown>;
  if (
    v === 1 &&
    typeof epoch === "string" &&
    typeof seen === "number" &&
    typeof base === "number"
  ) {
    if (!persisted) return kept;
    if (epoch === cursor.epoch && count(seen, cursor.cursor) && count(base, seen))
      return { baseline: run.drill ? base : seen, reset: cursor.reset, stored: [base, seen] };
  }
  const label = planLabel(dir, run.home);
  notes.push(
    `the digest read mark of ${label} is unreadable or from another cursor; every exception shows as new`,
  );
  return { ...kept, reset: persisted || cursor.reset };
}

function snapshotOf(dir: string, run: Run, label: string, result: Dir) {
  const path = join(dir, SNAPSHOT);
  const text = readFile(path);
  result.blind ||= text === undefined;
  if (text === undefined) return readSnapshot({ threads: [] }, run.maxChars);
  const data = JSON.parse(text) as unknown;
  const snapshot = readSnapshot(data, run.maxChars);
  result.blind ||= snapshot.threads.length === 0 && snapshot.notes.length > 0;
  const stated = parseInstant((data as { observed_at?: unknown }).observed_at);
  const at = stated?.offset === true ? stated.micros / 1000 : lstatSync(path).mtimeMs;
  if (run.now.micros / 1000 - at > run.staleMs) {
    result.rows.push(dirRow("snapshot-stale", label, false));
    result.blind = true;
  }
  return snapshot;
}

type Numbered = (key: unknown[], kind: string) => Pick<DigestRow, "n" | "since" | "new">;
type Index = ReturnType<typeof indexPlans>;

/** The tick's alerts as rows; an alert on a plan without an owner is `owner-missing`. */
function alertRows(dir: string, run: Run, index: Index, numbered: Numbered, result: Dir): void {
  const label = planLabel(dir, run.home);
  let snapshot: ReturnType<typeof readSnapshot>;
  try {
    snapshot = snapshotOf(dir, run, label, result);
  } catch {
    result.blind = true;
    result.rows.push(dirRow("snapshot-stale", label, true));
    result.notes.push(
      `could not read the conversation snapshot of ${label}; provide readable JSON`,
    );
    return;
  }
  let claimed: Record<string, string> = {};
  try {
    claimed = readClaims(dir).days;
  } catch {
    result.notes.push(`could not read the claim state of ${label}; deferred flags are left out`);
  }
  const { alerts, observations } = evaluate({
    ...run.tick,
    now: run.now.iso,
    day: run.day,
    plans: index.plans,
    threads: snapshot.threads,
    listing: snapshot.listing,
    claimed,
    full: true,
  });
  const repos = new Map(index.plans.map((plan) => [plan.slug, plan.repo ?? null]));
  for (const alert of alerts) {
    const owner = alert.owning_thread;
    result.rows.push({
      kind: owner === null ? "owner-missing" : (alert.classification as DigestRow["kind"]),
      ...(owner !== null && own(claimed, claimKey(alert)) !== run.day ? { deferred: true } : {}),
      repo: repos.get(alert.plan) ?? null,
      plan: alert.plan,
      item: alert.item,
      thread: alert.thread,
      owner,
      ...numbered([alert.plan, alert.item, alert.thread], alert.classification),
    });
  }
  result.notes.push(...snapshot.notes);
  result.unobserved = observations.filter((row) => row.classification === "unobserved").length;
}

/** One dir's rows and totals, or a `repo-unavailable` row when it cannot be listed. */
export function readDir(dir: string, run: Run): Dir | DigestRow {
  const label = planLabel(dir, run.home);
  let index: Index;
  try {
    if (!statSync(dir).isDirectory()) return dirRow("repo-unavailable", label, false);
    index = indexPlans(dir, { maxChars: run.maxChars, home: run.home, write: false });
  } catch {
    return dirRow("repo-unavailable", label, true);
  }
  const { cursor, note, absent } = readCursor(dir);
  const persisted = absent !== true && !cursor.reset;
  const notes = [...index.notes, ...(note === undefined ? [] : [note])];
  if (cursor.truncated)
    notes.push(`the observer cursor of ${label} is full; exceptions without a number show as new`);
  const { baseline: seen, reset, stored } = mark(dir, run, cursor, persisted, notes);
  const plans = new Map(index.plans.map((plan) => [plan.slug, plan]));
  const numbered: Numbered = (key, kind) => {
    const entry = cursor.keys.get(JSON.stringify(key));
    const n = entry?.classification === kind ? entry.n : null;
    return { n, since: n === null ? null : (entry?.since ?? null), new: n === null || n > seen };
  };
  const rows = index.unparsed.map((slug): DigestRow => ({
    kind: "unparsed",
    access: index.unreadable.includes(slug),
    repo: plans.get(slug)?.repo ?? null,
    plan: slug,
    item: null,
    thread: null,
    owner: plans.get(slug)?.owner ?? null,
    ...numbered([slug, null, null], "unparsed"),
  }));
  const repos = [...new Set(index.plans.flatMap((plan) => (filled(plan.repo) ? [plan.repo] : [])))];
  const plansCount = new Set([...plans.keys(), ...index.unparsed]).size;
  const result: Dir = {
    rows,
    notes,
    plans: plansCount,
    repos,
    unobserved: 0,
    cursor,
    seen,
    reset,
    stored,
    blind: !persisted,
  };
  alertRows(dir, run, index, numbered, result);
  return result;
}

const listing = (row: DigestRow) => JSON.stringify([row.repo, row.plan, row.item, row.thread]);
const cursorKey = (row: DigestRow) => JSON.stringify([row.plan, row.item, row.thread]);

/**
 * Move each plain read's mark to its cursor, but never past a cursor key this digest did not list
 * (omitted, even beside a listed key of the same number, rejected by the snapshot, or changed since
 * the tick), and not at all for a dir whose snapshot or cursor the digest could not use.
 */
export function saveMarks(dirs: ReadonlyMap<string, Dir>, shown: readonly DigestRow[]): string[] {
  const listed = new Set(shown.map(listing));
  const notes: string[] = [];
  for (const [path, dir] of dirs) {
    if (dir.blind) continue;
    const covered = dir.rows.filter((row) => row.n !== null && listed.has(listing(row)));
    const keys = new Set(covered.map(cursorKey));
    let seen = dir.cursor.cursor;
    for (const tracked of dir.cursor.keys) {
      const [key, { n }] = tracked;
      if (n > dir.seen && !keys.has(key)) seen = Math.min(seen, n - 1);
    }
    if (dir.stored?.[0] === dir.seen && dir.stored[1] === seen && !dir.reset) continue;
    const data = { v: 1, epoch: dir.cursor.epoch, base: dir.seen, seen };
    try {
      writeAtomic(join(path, MARK), JSON.stringify(data) + "\n");
    } catch {
      notes.push(`could not write the digest read mark in ${path}; make it a regular file`);
    }
  }
  return notes;
}
