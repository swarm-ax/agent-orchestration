import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";

import type { AssetsLoad } from "../../core/assets.ts";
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
// Pure CLI only: an older open run without a locator no longer blocks completeness.
const recent = 24 * 60 * 60_000;
type Located = { at: string; row: Row };
type Attempt = {
  at: string;
  reviewer: boolean;
  paused: boolean;
  /** A later completion of its ref, naming no run: it no longer blocks completeness. */
  ended: boolean;
  seen: number;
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
  ended: false,
  seen: 0,
  refs: new Set(),
  heads: new Set(),
  rows: [],
});
function refKeys(row: Row, { kind, item_id }: Row): string[] {
  const identity =
    text(kind) && (text(item_id) || typeof item_id === "number") ? [`${kind}:${item_id}`] : [];
  return text(row.ref) ? [...identity, `ref:${row.ref}`] : identity;
}
function merge(to: Attempt, from: Attempt): void {
  to.reviewer ||= from.reviewer;
  to.seen = Math.max(to.seen, from.seen);
  for (const key of from.refs) to.refs.add(key);
  for (const head of from.heads) to.heads.add(head);
  to.rows.push(...from.rows);
}
/** `select` names the worker apart from the selection: one attempt, under the worker's ID. */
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
/** The ID of the attempt a row is about, linking the worker a `select` names. */
function attemptId(ledger: Ledger, row: Row): string | undefined {
  // A final review's cap decision names the reviewer's run apart.
  const run = row.event === "review-cap" ? row.worker_run : row.run_id;
  if (row.event === "select" && text(run) && text(row.worker_run)) {
    linkWorker(ledger, run, row.worker_run);
    return row.worker_run;
  }
  return text(run) ? (ledger.links.get(run) ?? run) : undefined;
}
/**
 * A verdict closes its own run, never one reached through a selection's ID, and every running
 * reviewer of the same ref and head. A paused reviewer needs the verdict under its own run.
 */
function closeReview({ attempts }: Ledger, row: Row, refs: string[]): void {
  if (text(row.run_id)) attempts.delete(row.run_id);
  const head = row.head ?? row.head_sha;
  if (!text(head)) return;
  attempts.forEach((attempt, id) => {
    const running = attempt.reviewer && !attempt.paused && attempt.seen > 0;
    if (running && attempt.heads.has(head) && refs.some((key) => attempt.refs.has(key)))
      attempts.delete(id);
  });
}
/** A completion ends its run, unless it only paused a reviewer. */
function closeRun({ attempts }: Ledger, id: string | undefined, row: Row, refs: string[]): void {
  const pause = paused.has(row.outcome);
  if (id === undefined) {
    if (pause || row.role === "reviewer") return;
    for (const attempt of attempts.values())
      attempt.ended ||= !attempt.reviewer && refs.some((key) => attempt.refs.has(key));
    return;
  }
  const attempt = attempts.get(id);
  if (attempt !== undefined && pause) {
    attempt.reviewer ||= row.role === "reviewer";
    attempt.paused = attempt.reviewer;
    if (attempt.paused) return;
  }
  attempts.delete(id);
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
  const refs = refKeys(row, ref);
  if (row.event === "review-round" || row.event === "complete") {
    if (!text(named)) return;
    if (row.event === "review-round") closeReview(ledger, row, refs);
    else closeRun(ledger, id, row, refs);
    return;
  }
  // A cap decision without a worker's run opens nothing.
  if (row.event === "review-cap" && id === undefined) return;
  open(ledger, id ?? `ledger:${pos}`, attemptOf(row, ref, { repo, at, refs }));
}
/** What one opening row says about its attempt. */
function attemptOf(
  row: Row,
  ref: Row,
  from: { repo: string; at: string; refs: string[] },
): Attempt {
  // A selection receipt alone is only an offer.
  const dispatched = row.event !== "select-receipt" || text(row.worker_run);
  const head = row.head ?? row.head_sha;
  // A row without a readable time counts as recent.
  const time = Date.parse(text(row.ts) ? row.ts : "");
  const at = Number.isNaN(time) ? Number.MAX_SAFE_INTEGER : time;
  return {
    ...blank(from.at),
    reviewer: row.event === "review-cap" || row.role === "reviewer",
    seen: dispatched ? at : 0,
    refs: new Set(from.refs),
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
/**
 * `sessions` says a complete export already claims every live, paused and resumable thread, so a
 * run without a locator adds nothing to it.
 */
export function ledgerClaims(
  assets: string,
  repo: string,
  config: AssetsLoad,
  sessions = false,
): Claim[] {
  if (!config.ok) throw new Error("unreadable assets");
  const context = { repo, matches: repoMatcher(repo, repoAliases(config.assets)) };
  const file = join(dirname(assets), "ledger.jsonl");
  if (!lstatSync(file).isFile()) throw new Error("unreadable ledger");
  const ledger: Ledger = { attempts: new Map(), links: new Map() };
  for (const { text: line, pos, segment, number } of ledgerLines(file, { stable: true })) {
    if (line.trim() === "") continue;
    const at = `${segment}:${number}`;
    atLine(at, () => applyRow(ledger, object(JSON.parse(line)), context, { at, pos }));
  }
  const since = Date.now() - recent;
  let omitted = 0;
  const exposed: string[] = [];
  const claims = [...ledger.attempts].flatMap(([id, attempt]) => {
    if (attempt.seen === 0) return [];
    const usable = attempt.rows.filter(({ row }) => located([row]).length > 0);
    if (usable.length === 0) {
      if (sessions || attempt.ended || attempt.seen < since) omitted += 1;
      else exposed.push(`${attempt.at}: open attempt ${id}`);
    }
    return usable.flatMap(({ at, row }) => atLine(at, () => activeClaims([row], id, repo)));
  });
  const [first] = exposed;
  if (first !== undefined)
    throw new Error(
      `${first} has no ownership locator (${exposed.length} from the last 24 h); ` +
        "pass --sessions-file with a current export, or record its review-round or complete",
    );
  if (omitted > 0)
    note(
      `ledger: unlocated_omitted=${omitted} (${sessions ? "left to the sessions export" : "ended or older than 24 h"})`,
    );
  return claims;
}
