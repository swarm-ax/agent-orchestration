// The fleet supervisor's exception digest (#615): one compact JSON document the cross-repository
// orchestrator pulls on its own turn. It never wakes anyone: `requiresResponse` and `requestsWork`
// are always false. Pure: rows in, document out, the same bytes for the same rows in any order.
// - Rows rank by (severity, new first, since ascending with null last, repo, plan, item, thread),
//   strings by code point, then by the serialized item, a total order. Rows sharing (repo, plan,
//   item, thread), as from two plans dirs, are listed once.
// - Strings are cut (plan 60, item 40, thread and owner 40, repo 80, dir 100 code points); every
//   action is a fixed sentence per kind, so plan summaries and free text never enter the digest.
//   `repo` selects by the full name or the cut one shown, and a continuation repeats it in full.
// - Size: tokens = ceil(UTF-8 bytes / 3), more conservative than chars / 4 for JSON and IDs. The
//   budget is clamped to 500-4000 (4000 when not an integer), top_k to 1-50 (20). Items are added
//   greedily in rank order while the whole document fits, its size kept incrementally (linear),
//   and, unless `full` or `repo` lifts it, within top_k. The rest are counted in `omitted` (by kind
//   and new), and the action names the `--after` rerun, always past the last item shown. A header
//   that leaves no room for the next item drops `repos`, then falls back to the minimal
//   `over_budget` form, which keeps the leading notes that fit and says the budget is too small
//   instead of offering an `--after` that would not advance; `exceeds_budget` marks a minimal form
//   that is itself larger than the budget.
// - The cursor number, its reset and truncated flags and the first notes are always in the header,
//   with or without items, so a reader that only compares numbers still sees a lost or reset count.
import { Buffer } from "node:buffer";

import { shellQuote, shown } from "./text.ts";

/**
 * One fixed action per digest kind, in severity order: S1's alerts plus four digest-only kinds.
 * `unparsed` ranks last: a Markdown file in the plans dir that is not a readable plan must never
 * hide an operational alert behind top_k or the token budget (#1631).
 */
const ACTIONS = {
  failed: "inspect the failed thread, then retry or reassign the item",
  quota: "wait for the provider reset or move the item to another provider",
  interrupted: "resume the interrupted thread or reassign the item",
  cancelled: "confirm the cancellation or reassign the item",
  stalled: "check the stalled thread, then nudge or reassign it",
  "finished-unreported": "collect the finished thread's result and update the plan",
  "not open": "reopen the thread or update the item's Threads column",
  "no-thread": "assign a thread to the in-progress item",
  "self-assigned": "reconcile the item with its next milestone; no child result to collect",
  "waiting-external":
    "check ready work or other independent items; only external waits are pending",
  "owner-missing": "set Owner thread: in the plan",
  "snapshot-stale": "refresh the conversation snapshot",
  "repo-unavailable": "restore the plans dir or remove it from fleet.supervisor_plans_dirs",
  unparsed: "repair the plan as its stderr note says, so the local tick can read it",
} as const;

type DigestKind = keyof typeof ACTIONS;
export const DIGEST_KINDS = Object.keys(ACTIONS) as DigestKind[];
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

interface Digest {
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
const bytes = (text: string) => Buffer.byteLength(text);
const tokensOf = (size: number) => Math.ceil(size / 3);

/** A row with its sort keys and its serialized item, computed once: `{"rank":N` + body. */
interface Entry {
  row: DigestRow;
  severity: number;
  keys: Buffer[];
  body: string;
  size: number;
}

function entry(row: DigestRow): Entry {
  const body = JSON.stringify(item(row, 0)).slice('{"rank":0'.length);
  const fields = [row.since, row.repo, row.plan, row.item, row.thread, body];
  return {
    row,
    severity: SEVERITY.get(row.kind) ?? 0,
    keys: fields.map(points),
    body,
    size: bytes(body),
  };
}

function compare(a: Entry, b: Entry): number {
  if (a.severity !== b.severity) return a.severity - b.severity;
  if (a.row.new !== b.row.new) return a.row.new ? -1 : 1;
  if ((a.row.since === null) !== (b.row.since === null)) return a.row.since === null ? 1 : -1;
  for (let index = 0; index < a.keys.length; index++) {
    const order = Buffer.compare(a.keys[index] ?? points(null), b.keys[index] ?? points(null));
    if (order !== 0) return order;
  }
  return 0;
}

/** Rows once per (repo, plan, item, thread), or per kind and dir for rows without a plan. */
function ranked(rows: readonly DigestRow[]): Entry[] {
  const seen = new Set<string>();
  return rows
    .map(entry)
    .sort(compare)
    .filter(({ row }) => {
      const key = JSON.stringify(
        row.plan === null
          ? [row.kind, row.dir ?? null, row.repo]
          : [row.repo, row.plan, row.item, row.thread],
      );
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** Counts per kind, in severity order. */
function byKind(counts: ReadonlyMap<string, number>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const kind of DIGEST_KINDS) {
    const count = counts.get(kind) ?? 0;
    if (count > 0) result[kind] = count;
  }
  return result;
}

function tallyRows(entries: readonly Entry[]) {
  const kinds = new Map<string, number>();
  for (const { row } of entries) kinds.set(row.kind, (kinds.get(row.kind) ?? 0) + 1);
  return { kinds, fresh: entries.filter(({ row }) => row.new).length, total: entries.length };
}

/** Counts per full repository name, cut only for display, so names that cut alike stay apart. */
function repoCounts(entries: readonly Entry[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const { row } of entries) {
    const repo = row.repo ?? UNKNOWN_REPO;
    counts.set(repo, (counts.get(repo) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || Buffer.compare(points(a[0]), points(b[0])))
    .map(([repo, count]): [string, number] => [shown(repo, 80), count]);
}

const STUCK =
  "none: the next item does not fit the token budget; raise preferences.fleet.exception_digest_max_tokens";

interface Page {
  input: DigestInput;
  budget: number;
  head: Record<string, unknown>;
  entries: Entry[];
  first: number;
  repos: [string, number][];
}

/** The omitted footer after `shown` page items; a page that shows none never offers `--after`. */
function footer(page: Page, taken: number, rest: ReturnType<typeof tallyRows>) {
  const repo = page.input.repo === undefined ? "" : ` --repo ${shellQuote(page.input.repo)}`;
  const after = page.first + taken - 1;
  const action =
    rest.total === 0
      ? "none: every exception is listed"
      : taken === 0
        ? STUCK
        : `rerun supervise digest --full --after ${after}${repo} for the ${rest.total} omitted item(s)`;
  return { omitted: { count: rest.total, new: rest.fresh, byKind: byKind(rest.kinds) }, action };
}

const cutNotes = (notes: readonly string[], keep: number) =>
  notes.slice(0, keep).map((note) => shown(note, 160));

/**
 * The page at header `level` (0 with repos, 1 without), adding items while the document fits; its
 * size is kept incrementally, so the build is linear. Undefined when no item fits a non-empty page.
 */
function fill(page: Page, level: number, limit: number) {
  const notes = cutNotes(page.input.notes, TOP_NOTES);
  const listed = level === 0 ? page.repos.slice(0, TOP_REPOS) : [];
  const shell = JSON.stringify({
    ...page.head,
    notes,
    notes_more: page.input.notes.length - notes.length,
    repos: listed,
    repos_more: page.repos.length - listed.length,
    items: [],
  });
  const prefix = shell.slice(0, -2);
  const rest = tallyRows(page.entries);
  const close = (taken: number) => bytes(JSON.stringify(footer(page, taken, rest))) + 1;
  let size = bytes(prefix) + close(0);
  let taken = 0;
  while (taken < limit) {
    const next = page.entries[taken];
    if (next === undefined) break;
    const rank = String(page.first + taken);
    const grow = 8 + rank.length + next.size + (taken > 0 ? 1 : 0);
    const old = close(taken);
    rest.kinds.set(next.row.kind, (rest.kinds.get(next.row.kind) ?? 1) - 1);
    [rest.fresh, rest.total] = [rest.fresh - (next.row.new ? 1 : 0), rest.total - 1];
    const after = size + grow - old + close(taken + 1);
    if (tokensOf(after) > page.budget) {
      rest.kinds.set(next.row.kind, (rest.kinds.get(next.row.kind) ?? 0) + 1);
      [rest.fresh, rest.total] = [rest.fresh + (next.row.new ? 1 : 0), rest.total + 1];
      break;
    }
    [size, taken] = [after, taken + 1];
  }
  if (tokensOf(size) > page.budget || (taken === 0 && page.entries.length > 0)) return undefined;
  const items = page.entries
    .slice(0, taken)
    .map((e, index) => `{"rank":${page.first + index}${e.body}`);
  const text = `${prefix}${items.join(",")}],${JSON.stringify(footer(page, taken, rest)).slice(1)}`;
  return { text, taken };
}

/** The minimal form: the leading notes that fit beside the cursor and flags, no items. */
function minimal(page: Page): string {
  const rest = tallyRows(page.entries);
  const render = (keep: number, over: boolean) => {
    const notes = cutNotes(page.input.notes, keep);
    const tail = {
      notes,
      notes_more: page.input.notes.length - notes.length,
      ...footer(page, 0, rest),
    };
    return JSON.stringify({
      ...page.head,
      ...tail,
      over_budget: true,
      ...(over ? { exceeds_budget: true } : {}),
    });
  };
  let text = render(0, false);
  if (tokensOf(bytes(text)) > page.budget) return render(0, true);
  for (let keep = 1; keep <= Math.min(TOP_NOTES, page.input.notes.length); keep++) {
    const next = render(keep, false);
    if (tokensOf(bytes(next)) > page.budget) break;
    text = next;
  }
  return text;
}

/** A safe integer within [min, max]; anything else (NaN, Infinity, a fraction) is the default. */
const clamp = (value: number | undefined, min: number, max: number, fallback: number) =>
  value === undefined || !Number.isSafeInteger(value)
    ? fallback
    : Math.min(max, Math.max(min, value));

export function buildDigest(input: DigestInput): Digest {
  const all = ranked(input.rows);
  const after = clamp(input.after, 0, Number.MAX_SAFE_INTEGER, 0);
  const filter = input.repo;
  const named = (row: DigestRow) => {
    const repo = row.repo ?? UNKNOWN_REPO;
    return repo === filter || shown(repo, 80) === filter;
  };
  const entries = (filter === undefined ? all : all.filter(({ row }) => named(row))).slice(after);
  const totals = tallyRows(all);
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
      exceptions: totals.total,
      new: totals.fresh,
      byKind: {
        ...byKind(totals.kinds),
        ...(input.unobserved > 0 ? { unobserved: input.unobserved } : {}),
      },
    },
  };
  const budget = clamp(input.maxTokens, 500, 4000, 4000);
  const page: Page = { input, budget, head, entries, first: after + 1, repos: repoCounts(all) };
  const lifted = input.full === true || filter !== undefined;
  const limit = lifted ? entries.length : clamp(input.topK, 1, 50, 20);
  const rows = entries.map(({ row }) => row);
  for (const level of [0, 1]) {
    const filled = fill(page, level, limit);
    if (filled === undefined) continue;
    const tokens = tokensOf(bytes(filled.text));
    return {
      text: filled.text,
      tokens,
      shown: rows.slice(0, filled.taken),
      omitted: rows.slice(filled.taken),
    };
  }
  const text = minimal(page);
  return { text, tokens: tokensOf(bytes(text)), shown: [], omitted: rows };
}
