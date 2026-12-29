import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";

import type { AssetsLoad } from "../../core/assets.ts";
import {
  hasLossyNumber,
  loadArchiveReduced,
  persistReducedWrites,
  scanArchiveLines,
  type PendingReducedWrite,
  type ReducedArchiveSpec,
} from "../../host/ledger-cache.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { repoAliases } from "../landing/identity.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { activeClaims, located, note, reason, repoMatcher } from "./ownership-local.ts";
import { object, text, type Claim, type Row } from "./ownership-source.ts";
const commit = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?$`, "iu");
function ledgerLocator(row: Row, ref: Row, repo: string): Row {
  const head_sha = row.head_sha ?? row.head;
  const pr =
    ref.kind === "pr" && text(head_sha) && commit.test(head_sha)
      ? { forge: ref.authority, repo, id: ref.item_id, head_sha }
      : undefined;
  return {
    path: row.path ?? row.worktree_path ?? row.cwd,
    admin_dir: row.admin_dir,
    branch: row.branch,
    pr: row.pr ?? pr,
  };
}
const events = new Set([
  "select-receipt",
  "select",
  "dispatch-check",
  "review-cap",
  "review-round",
  "complete",
]);
// A reviewer stopped by one of these is paused, not finished: only its verdict closes it.
const paused = new Set<unknown>(["quota", "incomplete"]);
// An older open run without a locator no longer blocks completeness.
const recent = 24 * 60 * 60_000;
type Located = { at: string; row: Row };
type Attempt = {
  at: string;
  reviewer: boolean;
  paused: boolean;
  /** Some row gave it a run ID, so only an event naming that run can end it. */
  named: boolean;
  /** A later completion of its ref ended this unnamed attempt: it no longer blocks completeness. */
  ended: boolean;
  seen: number;
  identities: Set<string>;
  refs: Set<string>;
  heads: Set<string>;
  rows: Located[];
};
type Ledger = {
  /** `seen` is the last dispatch time; a selection not dispatched yet has none and opens nothing. */
  attempts: Map<string, Attempt>;
  /** A selection's ID, to the worker's run that `select` bound it to. */
  links: Map<string, string>;
};
type LedgerContext = { repo: string; matches: (named: unknown) => boolean };
type Position = { at: string; pos: number };
const blank = (at: string): Attempt => ({
  at,
  reviewer: false,
  paused: false,
  named: false,
  ended: false,
  seen: 0,
  identities: new Set(),
  refs: new Set(),
  heads: new Set(),
  rows: [],
});
type RefKey = { identity?: string; ref?: string };
function refKey(row: Row, { kind, item_id }: Row): RefKey {
  // An `unverified` identity names no forge item, so only the written ref compares.
  const known = text(kind) && kind !== "unverified";
  return {
    ...(known && (text(item_id) || typeof item_id === "number")
      ? { identity: `${kind}:${item_id}` }
      : {}),
    ...(text(row.ref) ? { ref: row.ref } : {}),
  };
}
/** Two structured identities decide alone; the written ref compares only when one side has none. */
function sameRef(attempt: Attempt, { identity, ref }: RefKey): boolean {
  if (identity !== undefined && attempt.identities.size > 0)
    return attempt.identities.has(identity);
  return ref !== undefined && attempt.refs.has(ref);
}
function merge(to: Attempt, from: Attempt): void {
  to.reviewer ||= from.reviewer;
  to.named ||= from.named;
  to.seen = Math.max(to.seen, from.seen);
  for (const key of from.identities) to.identities.add(key);
  for (const key of from.refs) to.refs.add(key);
  for (const head of from.heads) to.heads.add(head);
  to.rows.push(...from.rows);
}
/** A `select` or its receipt names the worker apart from the selection: one attempt, under the worker's ID. */
function linkWorker({ attempts, links }: Ledger, selection: string, worker: string): void {
  if (selection === worker) return;
  links.set(selection, worker);
  const from = attempts.get(selection);
  if (from === undefined) return;
  attempts.delete(selection);
  const to = attempts.get(worker);
  if (to === undefined) attempts.set(worker, from);
  else merge(to, from);
}
/** The ID of the attempt a row is about, linking the worker a selection names. */
function attemptId(ledger: Ledger, row: Row): string | undefined {
  // A final review's cap decision names the reviewer's run apart.
  const run = row.event === "review-cap" ? row.worker_run : row.run_id;
  const selection = row.event === "select" || row.event === "select-receipt";
  if (selection && text(run) && text(row.worker_run)) {
    linkWorker(ledger, run, row.worker_run);
    return row.worker_run;
  }
  return text(run) ? (ledger.links.get(run) ?? run) : undefined;
}
/**
 * A verdict closes its own run, never one reached through a selection's ID, and every running
 * reviewer of the same ref and head. A paused reviewer needs the verdict under its own run.
 */
function closeReview({ attempts }: Ledger, row: Row, key: RefKey): void {
  if (text(row.run_id)) attempts.delete(row.run_id);
  const head = row.head ?? row.head_sha;
  if (!text(head)) return;
  attempts.forEach((attempt, id) => {
    const running = attempt.reviewer && !attempt.paused && attempt.seen > 0;
    if (running && attempt.heads.has(head) && sameRef(attempt, key)) attempts.delete(id);
  });
}
/**
 * A completion ends the run it names, unless it only paused a reviewer. A selection's ID can pause
 * the worker it reaches, never end it.
 */
function closeRun({ attempts }: Ledger, id: string | undefined, row: Row, key: RefKey): void {
  const pause = paused.has(row.outcome);
  if (id === undefined) {
    if (pause || row.role === "reviewer") return;
    for (const attempt of attempts.values())
      attempt.ended ||= !attempt.named && !attempt.reviewer && sameRef(attempt, key);
    return;
  }
  const attempt = attempts.get(id);
  if (attempt !== undefined && pause) {
    attempt.reviewer ||= row.role === "reviewer";
    attempt.paused = attempt.reviewer;
    if (attempt.paused) return;
  }
  if (text(row.run_id)) attempts.delete(row.run_id);
}
/** Keep a row's locator under its run; a dispatch reopens what a pause or completion changed. */
function open({ attempts }: Ledger, key: string, found: Attempt): void {
  const attempt = attempts.get(key);
  if (attempt === undefined) {
    attempts.set(key, found);
    return;
  }
  if (found.seen > 0) {
    if (attempt.seen === 0) attempt.at = found.at;
    attempt.paused = attempt.ended = false;
  }
  merge(attempt, found);
}
/** Apply one ledger row to the open attempts. */
function applyRow(
  ledger: Ledger,
  row: Row,
  { repo, matches }: LedgerContext,
  { at, pos }: Position,
): void {
  if (!text(row.event)) throw new Error("bad ledger event");
  if (!events.has(row.event)) return;
  // A rejected or unverified check launched nothing.
  if (row.event === "dispatch-check" && row.result !== "ok") return;
  const ref = row.ref_identity === undefined ? {} : object(row.ref_identity);
  const { authority, repo_path } = ref;
  const named = text(authority) && text(repo_path) ? `${authority}/${repo_path}` : row.repo;
  if (!matches(named)) return;
  const id = attemptId(ledger, row);
  const key = refKey(row, ref);
  if (row.event === "review-round" || row.event === "complete") {
    if (!text(named)) return;
    if (row.event === "review-round") closeReview(ledger, row, key);
    else closeRun(ledger, id, row, key);
    return;
  }
  // A cap decision without a worker's run opens nothing.
  if (row.event === "review-cap" && id === undefined) return;
  const attempt = attemptOf(row, ref, { repo, at, key });
  attempt.named = id !== undefined;
  open(ledger, id ?? `ledger:${pos}`, attempt);
}
/** What one opening row says about its attempt. */
function attemptOf(row: Row, ref: Row, from: { repo: string; at: string; key: RefKey }): Attempt {
  // A selection receipt alone is only an offer, and an unverified selection launched nothing known.
  const dispatched =
    row.verified !== false && (row.event !== "select-receipt" || text(row.worker_run));
  const head = row.head ?? row.head_sha;
  // A row without a readable time counts as recent.
  const time = Date.parse(text(row.ts) ? row.ts : "");
  const at = Number.isNaN(time) ? Number.MAX_SAFE_INTEGER : time;
  return {
    ...blank(from.at),
    reviewer: row.event === "review-cap" || row.role === "reviewer",
    seen: dispatched ? at : 0,
    identities: new Set(from.key.identity === undefined ? [] : [from.key.identity]),
    refs: new Set(from.key.ref === undefined ? [] : [from.key.ref]),
    heads: new Set(text(head) ? [head] : []),
    rows: [{ at: from.at, row: ledgerLocator(row, ref, from.repo) }],
  };
}
/** Run `read`, naming the ledger line it failed on. */
function atLine<T>(at: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new Error(`${at}: ${reason(error)}`);
  }
}
const projectedFields = [
  "event",
  "result",
  "ref_identity",
  "repo",
  "ref",
  "run_id",
  "worker_run",
  "role",
  "outcome",
  "verified",
  "ts",
  "head",
  "head_sha",
  "path",
  "worktree_path",
  "cwd",
  "admin_dir",
  "branch",
  "pr",
] as const;

type OwnershipArchiveEntry = readonly [number: number, row: Row];
type OwnershipArchiveError = { readonly number: number; readonly message: string };
type OwnershipArchiveSummary = {
  readonly entries: readonly OwnershipArchiveEntry[];
  readonly lineCount: number;
  readonly error: OwnershipArchiveError | null;
};
type CacheEnv = Readonly<Record<string, string | undefined>>;
type LedgerClaimsOptions = {
  readonly env?: CacheEnv;
  readonly nowNs?: () => bigint;
  readonly onCacheResult?: (stats: { hits: number; misses: number }) => void;
};

class ArchiveLineError extends Error {
  readonly number: number;
  constructor(number: number, message: string) {
    super(message);
    this.number = number;
  }
}

const isObj = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function projectRow(row: Row): Row {
  const out: Row = {};
  for (const field of projectedFields) {
    if (row[field] !== undefined) out[field] = row[field];
  }
  return out;
}

function isOwnershipEntry(value: unknown, lineCount: number): value is OwnershipArchiveEntry {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [number, row] = value as unknown[];
  if (!isInt(number) || number < 1 || number > lineCount || !isObj(row)) return false;
  if (typeof row.event !== "string" || !events.has(row.event)) return false;
  return row.event !== "dispatch-check" || row.result === "ok";
}

function parseOwnershipSummary(value: unknown): OwnershipArchiveSummary | undefined {
  if (!isObj(value) || !isInt(value.lineCount) || value.error !== null) return undefined;
  if (!Array.isArray(value.entries)) return undefined;
  const lineCount = value.lineCount;
  if (!value.entries.every((entry) => isOwnershipEntry(entry, lineCount))) return undefined;
  return { entries: value.entries, lineCount, error: null };
}

function reduceOwnershipArchive(fd: number): OwnershipArchiveSummary {
  const entries: OwnershipArchiveEntry[] = [];
  let lineCount = 0;
  try {
    scanArchiveLines(fd, (block, from, to) => {
      const number = ++lineCount;
      const line = block.toString("utf8", from, to);
      if (line.trim() === "") return;
      let row: Row;
      try {
        row = object(JSON.parse(line));
        if (!text(row.event)) throw new Error("bad ledger event");
      } catch (cause) {
        throw new ArchiveLineError(number, reason(cause));
      }
      if (!events.has(row.event)) return;
      if (row.event === "dispatch-check" && row.result !== "ok") return;
      entries.push([number, projectRow(row)]);
    });
    return { entries, lineCount, error: null };
  } catch (cause) {
    if (cause instanceof ArchiveLineError)
      return { entries: [], lineCount, error: { number: cause.number, message: cause.message } };
    throw cause;
  }
}

const OWNERSHIP_ARCHIVE_SPEC: ReducedArchiveSpec<OwnershipArchiveSummary> = {
  id: `worktree-ownership-ledger:${[...events].sort().join(",")}:${projectedFields.join(",")}`,
  version: 2,
  reduce: reduceOwnershipArchive,
  parse: parseOwnershipSummary,
  canPersist: (summary) => summary.error === null && !hasLossyNumber(summary.entries),
};

export function ledgerClaims(
  assets: string,
  repo: string,
  config: AssetsLoad,
  options: LedgerClaimsOptions = {},
): Claim[] {
  if (!config.ok) throw new Error("unreadable assets");
  const context = { repo, matches: repoMatcher(repo, repoAliases(config.assets)) };
  const file = join(dirname(assets), "ledger.jsonl");
  if (!lstatSync(file).isFile()) throw new Error("unreadable ledger");
  const env = options.env ?? process.env;
  const cacheOptions = options.nowNs === undefined ? undefined : { nowNs: options.nowNs };
  let ledger: Ledger = { attempts: new Map(), links: new Map() };
  let pending: PendingReducedWrite[] = [];
  let hits = 0;
  let misses = 0;
  const readArchives = (listed: readonly string[]): number => {
    ledger = { attempts: new Map(), links: new Map() };
    pending = [];
    hits = 0;
    misses = 0;
    let posOffset = 0;
    for (const archive of listed) {
      const loaded = loadArchiveReduced(archive, OWNERSHIP_ARCHIVE_SPEC, env, cacheOptions);
      if (loaded.hit) hits++;
      else misses++;
      const summary = loaded.value;
      if (summary.error !== null)
        throw new Error(`${archive}:${summary.error.number}: ${summary.error.message}`);
      for (const [number, row] of summary.entries) {
        const at = `${archive}:${number}`;
        atLine(at, () => applyRow(ledger, row, context, { at, pos: posOffset + number - 1 }));
      }
      posOffset += summary.lineCount;
      if (loaded.pending !== undefined) pending.push(loaded.pending);
    }
    return posOffset;
  };
  // Active ledger.jsonl is never cached and is always fully validated line by line.
  for (const { text: line, pos, segment, number } of ledgerLines(file, {
    stable: true,
    readArchives,
  })) {
    if (line.trim() === "") continue;
    const at = `${segment}:${number}`;
    atLine(at, () => applyRow(ledger, object(JSON.parse(line)), context, { at, pos }));
  }
  const since = Date.now() - recent;
  let omitted = 0;
  let recentUnlocated = 0;
  const claims = [...ledger.attempts].flatMap(([id, attempt]) => {
    if (attempt.seen === 0) return [];
    const usable = attempt.rows.filter(({ row }) => located([row]).length > 0);
    if (usable.length === 0) {
      omitted += 1;
      if (!attempt.ended && attempt.seen > since) {
        recentUnlocated += 1;
      }
    }
    return usable.flatMap(({ at, row }) => atLine(at, () => activeClaims([row], id, repo)));
  });
  options.onCacheResult?.({ hits, misses });
  if (pending.length > 0) persistReducedWrites(pending, env, cacheOptions);
  if (omitted > 0) note(`ledger: unlocated_omitted=${omitted} (recent open: ${recentUnlocated})`);
  return claims;
}
