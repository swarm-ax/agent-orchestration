// The fleet supervisor's exception digest (#615): one compact JSON document the cross-repository
// orchestrator pulls on its own turn. It never wakes anyone: `requiresResponse` and `requestsWork`
// are always false. Pure: rows in, document out, the same bytes for the same rows in any order.
// - Rows rank by (severity, new first, since ascending with null last, repo, plan, item, thread),
//   strings by code point, then by the serialized item, a total order. Rows sharing (plan, item,
//   thread), as from two plans dirs, are listed once.
// - Strings are cut (plan 60, item 40, thread and owner 40, repo 80, dir 100 code points); every
//   action is a fixed sentence per kind, so plan summaries and free text never enter the digest.
// - Size: tokens = ceil(UTF-8 bytes / 3), more conservative than chars / 4 for JSON and IDs.
//   Items are added greedily in rank order while the whole document fits `maxTokens` and, unless
//   `full` or `repo` lifts it, `topK`; the rest are counted in `omitted` (by kind and new) and the
//   action names the rerun that pages them. A header that does not fit drops `repos`, then falls
//   back to the minimal `over_budget` form, which still carries the cursor flags and note count.
// - The cursor number, its reset and truncated flags and the first notes are always in the header,
//   with or without items, so a reader that only compares numbers still sees a lost or reset count.
import { Buffer } from "node:buffer";

import { shellQuote, shown } from "./text.ts";

/** Digest kinds in severity order: S1's alerts plus four digest-only kinds. */
export const DIGEST_KINDS = [
  "unparsed",
  "failed",
  "quota",
  "interrupted",
  "cancelled",
  "stalled",
  "finished-unreported",
  "not open",
  "no-thread",
  "self-assigned",
  "owner-missing",
  "snapshot-stale",
  "repo-unavailable",
] as const;

export type DigestKind = (typeof DIGEST_KINDS)[number];

const ACTIONS: Readonly<Record<DigestKind, string>> = {
  unparsed: "fix the plan's Items table so the local tick can read it",
  failed: "inspect the failed thread, then retry or reassign the item",
  quota: "wait for the provider reset or move the item to another provider",
  interrupted: "resume the interrupted thread or reassign the item",
  cancelled: "confirm the cancellation or reassign the item",
  stalled: "check the stalled thread, then nudge or reassign it",
  "finished-unreported": "collect the finished thread's result and update the plan",
  "not open": "reopen the thread or update the item's Threads column",
  "no-thread": "assign a thread to the in-progress item",
  "self-assigned": "reconcile the item with its next milestone; no child result to collect",
  "owner-missing": "set Owner thread: in the plan",
  "snapshot-stale": "refresh the conversation snapshot",
  "repo-unavailable": "restore the plans dir or remove it from fleet.supervisor_plans_dirs",
};
const ACCESS: Readonly<Partial<Record<DigestKind, string>>> = {
  unparsed: "restore read access to the plan file and keep it a regular file",
  "snapshot-stale": "provide readable conversation snapshot JSON",
};

const SEVERITY = new Map<string, number>(DIGEST_KINDS.map((kind, index) => [kind, index]));
const UNKNOWN_REPO = "(unknown)";
const TOP_REPOS = 10;
const TOP_NOTES = 5;

export interface DigestRow {
  kind: DigestKind;
  /** The file behind the row could not be read: the action names access, not content. */
  access?: boolean;
  /** Its transition is newer than the last digest read, or it has no transition number. */
  new: boolean;
  /** Its block is not claimed yet, so its owner has not been told; a later tick claims it. */
  deferred?: boolean;
  repo: string | null;
  plan: string | null;
  item: string | null;
  thread: string | null;
  owner: string | null;
  since: string | null;
  /** The plans dir, shown on rows about the dir itself. */
  dir?: string;
  /** The cursor's transition number, for the reader's mark; never serialized. */
  n: number | null;
}

export interface DigestInput {
  day: string;
  generatedAt: string;
  /** The sum of every plans dir's cursor number: compare it only while `cursorReset` is false. */
  cursor: number;
  cursorReset: boolean;
  cursorTruncated: boolean;
  dirs: number;
  plans: number;
  repos: number;
  unobserved: number;
  notes: readonly string[];
  rows: readonly DigestRow[];
  topK: number;
  maxTokens: number;
  repo?: string;
  full?: boolean;
  /** Show only ranks after this one. */
  after?: number;
}

export interface Digest {
  text: string;
  tokens: number;
  shown: DigestRow[];
  omitted: DigestRow[];
}

export const digestTokens = (text: string): number => Math.ceil(Buffer.byteLength(text) / 3);

const cut = (value: string | null, limit: number) => (value === null ? null : shown(value, limit));

function item(row: DigestRow, rank: number) {
  return {
    rank,
    kind: row.kind,
    new: row.new,
    ...(row.deferred === true ? { deferred: true } : {}),
    repo: cut(row.repo, 80),
    plan: cut(row.plan, 60),
    item: cut(row.item, 40),
    thread: cut(row.thread, 40),
    owner: cut(row.owner, 40),
    since: row.since,
    ...(row.dir === undefined ? {} : { dir: shown(row.dir, 100) }),
    action: (row.access === true ? ACCESS[row.kind] : undefined) ?? ACTIONS[row.kind],
  };
}

const points = (value: string | null) => Buffer.from(value ?? "", "utf8");

function compare(a: DigestRow, b: DigestRow): number {
  const severity = (SEVERITY.get(a.kind) ?? 0) - (SEVERITY.get(b.kind) ?? 0);
  if (severity !== 0) return severity;
  if (a.new !== b.new) return a.new ? -1 : 1;
  if (a.since !== b.since) {
    if (a.since === null || b.since === null) return a.since === null ? 1 : -1;
    return Buffer.compare(points(a.since), points(b.since));
  }
  for (const field of ["repo", "plan", "item", "thread"] as const) {
    const order = Buffer.compare(points(a[field]), points(b[field]));
    if (order !== 0) return order;
  }
  return Buffer.compare(points(JSON.stringify(item(a, 0))), points(JSON.stringify(item(b, 0))));
}

/** Rows once per (plan, item, thread), or per dir and kind for rows about a dir, in rank order. */
function ranked(rows: readonly DigestRow[]): DigestRow[] {
  const seen = new Set<string>();
  return [...rows].sort(compare).filter((row) => {
    const key = JSON.stringify(
      row.plan === null ? [row.kind, row.dir ?? null] : [row.plan, row.item, row.thread],
    );
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Counts per key, in first-seen order of `order`. */
function tally(keys: readonly string[], order: readonly string[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const result: Record<string, number> = {};
  for (const key of order) {
    const count = counts.get(key);
    if (count !== undefined) result[key] = count;
  }
  return result;
}

function repoCounts(rows: readonly DigestRow[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const repo = row.repo ?? UNKNOWN_REPO;
    counts.set(repo, (counts.get(repo) ?? 0) + 1);
  }
  return [...counts]
    .map(([repo, count]): [string, number] => [cut(repo, 80) ?? "", count])
    .sort((a, b) => b[1] - a[1] || Buffer.compare(points(a[0]), points(b[0])));
}

interface Context {
  input: DigestInput;
  all: DigestRow[];
  page: DigestRow[];
  first: number;
}

function footer(context: Context, count: number) {
  const rest = context.page.slice(count);
  const last = context.first + count - 1;
  const repo =
    context.input.repo === undefined ? "" : ` --repo ${shellQuote(shown(context.input.repo, 80))}`;
  const action =
    rest.length === 0
      ? "none: every exception is listed"
      : `rerun supervise digest --full --after ${last}${repo} for the ${rest.length} omitted item(s)`;
  const omitted = {
    count: rest.length,
    new: rest.filter((row) => row.new).length,
    byKind: tally(
      rest.map((row) => row.kind),
      DIGEST_KINDS,
    ),
  };
  return { omitted, action };
}

/** The document with the first `count` page items, at header `level` (0 full, 1 no repos, 2 minimal). */
function render(context: Context, count: number, level: number): string {
  const { input, all } = context;
  const repos = repoCounts(all);
  const listed = level === 0 ? repos.slice(0, TOP_REPOS) : [];
  const head = {
    v: 1,
    kind: "fleet-exception-digest",
    day: input.day,
    generated_at: input.generatedAt,
    cursor: input.cursor,
    cursor_reset: input.cursorReset,
    cursor_truncated: input.cursorTruncated,
    requiresResponse: false,
    requestsWork: false,
    totals: {
      dirs: input.dirs,
      plans: input.plans,
      repos: input.repos,
      exceptions: all.length,
      new: all.filter((row) => row.new).length,
      byKind: {
        ...tally(
          all.map((row) => row.kind),
          DIGEST_KINDS,
        ),
        ...(input.unobserved > 0 ? { unobserved: input.unobserved } : {}),
      },
    },
  };
  const { omitted, action } = footer(context, count);
  if (level === 2)
    return JSON.stringify({
      ...head,
      notes_more: input.notes.length,
      omitted,
      action,
      over_budget: true,
    });
  const notes = input.notes.slice(0, TOP_NOTES).map((note) => shown(note, 160));
  const items = context.page.slice(0, count).map((row, index) => item(row, context.first + index));
  return JSON.stringify({
    ...head,
    notes,
    notes_more: input.notes.length - notes.length,
    repos: listed,
    repos_more: repos.length - listed.length,
    items,
    omitted,
    action,
  });
}

export function buildDigest(input: DigestInput): Digest {
  const all = ranked(input.rows);
  const after = Math.max(0, input.after ?? 0);
  const filter = input.repo;
  const matching =
    filter === undefined ? all : all.filter((row) => (row.repo ?? UNKNOWN_REPO) === filter);
  const page = matching.slice(after);
  const context: Context = { input, all, page, first: after + 1 };
  const limit = Math.min(
    page.length,
    input.full === true || filter !== undefined ? Infinity : input.topK,
  );
  const fits = (text: string) => digestTokens(text) <= input.maxTokens;
  for (const level of [0, 1]) {
    let text = render(context, 0, level);
    if (!fits(text)) continue;
    let count = 0;
    while (count < limit) {
      const next = render(context, count + 1, level);
      if (!fits(next)) break;
      [text, count] = [next, count + 1];
    }
    return {
      text,
      tokens: digestTokens(text),
      shown: page.slice(0, count),
      omitted: page.slice(count),
    };
  }
  const text = render(context, 0, 2);
  return { text, tokens: digestTokens(text), shown: [], omitted: page };
}
