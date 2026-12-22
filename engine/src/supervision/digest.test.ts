// The fleet supervisor's exception digest (#615 S3c): a fixed v1 schema, a deterministic total
// ranking, top-k, the ceil(bytes / 3) estimator and greedy truncation to a hard token budget that
// always says what it left out, and the cursor and note signals a reader must never lose.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import process from "node:process";
import { test } from "node:test";

import fc from "fast-check";

import {
  DIGEST_KINDS,
  buildDigest,
  digestTokens,
  type DigestInput,
  type DigestRow,
} from "./entry.ts";

const BASE: Omit<DigestInput, "rows"> = {
  day: "2026-12-21",
  generatedAt: "2026-12-21T10:00:00.000Z",
  cursor: 0,
  cursorReset: false,
  cursorTruncated: false,
  dirs: 1,
  plans: 0,
  repos: 0,
  unobserved: 0,
  notes: [],
  topK: 20,
  maxTokens: 4000,
};

function row(over: Partial<DigestRow> = {}): DigestRow {
  return {
    kind: "stalled",
    new: false,
    repo: "acme/web",
    plan: "plan",
    item: "I1",
    thread: "thread-1",
    owner: "owner-1",
    since: null,
    n: null,
    ...over,
  };
}

type Doc = Record<string, unknown> & {
  items: Array<Record<string, unknown>>;
  omitted: { count: number; new: number; byKind: Record<string, number> };
  totals: Record<string, unknown> & { byKind: Record<string, number> };
};

function digest(rows: DigestRow[], over: Partial<DigestInput> = {}) {
  const built = buildDigest({ ...BASE, ...over, rows });
  return { ...built, doc: JSON.parse(built.text) as Doc };
}

const many = (count: number, over: (index: number) => Partial<DigestRow> = () => ({})) =>
  Array.from({ length: count }, (_, index) =>
    row({ plan: `plan-${String(index).padStart(3, "0")}`, ...over(index) }),
  );

void test("the estimator is ceil(UTF-8 bytes / 3)", () => {
  assert.equal(digestTokens(""), 0);
  assert.equal(digestTokens("abc"), 1);
  assert.equal(digestTokens("abcd"), 2);
  assert.equal(digestTokens("é"), 1);
  assert.equal(digestTokens("😀"), 2);
});

void test("schema v1: fixed key order, never a request, one fixed action per kind", () => {
  const { doc, text } = digest([row({ new: true, since: "2026-12-21T09:12:00Z" })]);
  assert.deepEqual(Object.keys(doc), [
    "v",
    "kind",
    "day",
    "generated_at",
    "cursor",
    "cursor_reset",
    "cursor_truncated",
    "requiresResponse",
    "requestsWork",
    "totals",
    "notes",
    "notes_more",
    "repos",
    "repos_more",
    "items",
    "omitted",
    "action",
  ]);
  assert.equal(doc.v, 1);
  assert.equal(doc.kind, "fleet-exception-digest");
  assert.equal(doc.requiresResponse, false);
  assert.equal(doc.requestsWork, false);
  assert.deepEqual(Object.keys(doc.totals), [
    "dirs",
    "plans",
    "repos",
    "exceptions",
    "new",
    "byKind",
  ]);
  assert.deepEqual(doc.items, [
    {
      rank: 1,
      kind: "stalled",
      new: true,
      repo: "acme/web",
      plan: "plan",
      item: "I1",
      thread: "thread-1",
      owner: "owner-1",
      since: "2026-12-21T09:12:00Z",
      action: "check the stalled thread, then nudge or reassign it",
    },
  ]);
  assert.deepEqual(doc.omitted, { count: 0, new: 0, byKind: {} });
  assert.equal(doc.action, "none: every exception is listed");
  assert.ok(!text.includes("\n"));
});

void test("optional item keys sit at fixed places: deferred after new, dir after since", () => {
  const { doc } = digest([
    row({ deferred: true }),
    row({
      kind: "repo-unavailable",
      plan: null,
      item: null,
      thread: null,
      owner: null,
      repo: null,
      dir: "~/plans",
    }),
  ]);
  assert.deepEqual(Object.keys(doc.items[0] ?? {}), [
    "rank",
    "kind",
    "new",
    "deferred",
    "repo",
    "plan",
    "item",
    "thread",
    "owner",
    "since",
    "action",
  ]);
  assert.deepEqual(Object.keys(doc.items[1] ?? {}), [
    "rank",
    "kind",
    "new",
    "repo",
    "plan",
    "item",
    "thread",
    "owner",
    "since",
    "dir",
    "action",
  ]);
});

void test("every kind has a fixed action of at most 100 characters; unreadable files name access", () => {
  for (const kind of DIGEST_KINDS) {
    const { doc } = digest([row({ kind })]);
    const action = String(doc.items[0]?.action);
    assert.ok(action.length > 0 && action.length <= 100, kind);
  }
  const unparsed = digest([row({ kind: "unparsed", access: true })]).doc.items[0]?.action;
  assert.ok(String(unparsed).includes("access"));
  const stale = digest([row({ kind: "snapshot-stale", access: true })]).doc.items[0]?.action;
  assert.equal(stale, "provide readable conversation snapshot JSON");
  assert.equal(
    digest([row({ kind: "owner-missing" })]).doc.items[0]?.action,
    "set Owner thread: in the plan",
  );
});

void test("strings are cut: plan 60, item 40, thread and owner 40, repo 80, dir 100 code points", () => {
  const long = (char: string, count: number) => char.repeat(count);
  const { doc } = digest([
    row({
      plan: long("p", 61),
      item: long("i", 41),
      thread: long("t", 200),
      owner: long("o", 41),
      repo: long("r", 81),
    }),
    row({ kind: "repo-unavailable", dir: long("d", 101), plan: null, item: null, thread: null }),
  ]);
  const [first = {}, second = {}] = doc.items;
  assert.equal(first.plan, long("p", 59) + "…");
  assert.equal(first.item, long("i", 39) + "…");
  assert.equal(first.thread, long("t", 39) + "…");
  assert.equal(first.owner, long("o", 39) + "…");
  assert.equal(first.repo, long("r", 79) + "…");
  assert.equal(second.dir, long("d", 99) + "…");
});

void test("ranking: severity, new first, since ascending with null last, then repo, plan, item, thread", () => {
  const reversed = [...DIGEST_KINDS].reverse().map((kind) => row({ kind, plan: kind }));
  assert.deepEqual(
    digest(reversed).doc.items.map((item) => item.kind),
    [...DIGEST_KINDS],
  );
  const same = [
    row({ plan: "z", since: null }),
    row({ plan: "y", since: "2026-12-21T09:00:00Z" }),
    row({ plan: "x", since: "2026-12-21T08:00:00Z" }),
    row({ plan: "w", new: true, since: null }),
    row({ repo: "b/b", plan: "v", since: null }),
    row({ plan: "z", item: "I0", since: null }),
    row({ plan: "z", item: "I1", thread: "a", since: null }),
  ];
  assert.deepEqual(
    digest(same).doc.items.map((item) => [item.plan, item.item, item.thread]),
    [
      ["w", "I1", "thread-1"],
      ["x", "I1", "thread-1"],
      ["y", "I1", "thread-1"],
      ["z", "I0", "thread-1"],
      ["z", "I1", "a"],
      ["z", "I1", "thread-1"],
      ["v", "I1", "thread-1"],
    ],
  );
});

void test("strings compare by code point, not by UTF-16 unit", () => {
  const rows = [row({ repo: "\u{1F600}/a", plan: "p1" }), row({ repo: "\uFFFF/a", plan: "p2" })];
  assert.deepEqual(
    digest(rows).doc.items.map((item) => item.repo),
    ["\uFFFF/a", "\u{1F600}/a"],
  );
});

void test("the same exception from two plans dirs is listed once", () => {
  const rows = [row({ owner: "b" }), row({ owner: "a" }), row({ item: "I2" })];
  const { doc } = digest(rows);
  assert.equal(doc.items.length, 2);
  assert.equal(doc.items[0]?.owner, "a");
  assert.equal(doc.totals.exceptions, 2);
});

void test("top-k: 37 exceptions show the first 20 and count the other 17 by kind", () => {
  const rows = many(37, (index) => ({
    kind: index % 3 === 0 ? "failed" : "stalled",
    new: index < 4,
  }));
  const { doc, shown, omitted } = digest(rows);
  assert.equal(doc.items.length, 20);
  assert.equal(shown.length, 20);
  assert.equal(omitted.length, 17);
  assert.equal(doc.omitted.count, 17);
  assert.equal(
    Object.values(doc.omitted.byKind).reduce((sum, count) => sum + count, 0),
    17,
  );
  assert.deepEqual(doc.totals.byKind, { failed: 13, stalled: 24 });
  assert.equal(doc.totals.exceptions, 37);
  assert.equal(doc.totals.new, 4);
  assert.equal(doc.omitted.new, 0);
  assert.equal(doc.action, "rerun supervise digest --full --after 20 for the 17 omitted item(s)");
});

void test("a low budget truncates greedily below k and still counts every omitted item", () => {
  const rows = many(37, () => ({ thread: "t".repeat(200), owner: "o".repeat(200), new: true }));
  const { doc, text, tokens } = digest(rows, { maxTokens: 500 });
  assert.ok(tokens <= 500, String(tokens));
  assert.equal(tokens, digestTokens(text));
  assert.ok(doc.items.length > 0 && doc.items.length < 20);
  assert.equal(doc.items.length + doc.omitted.count, 37);
  assert.equal(doc.omitted.new, doc.omitted.count);
});

void test("a header over budget drops repos, then falls back to the minimal form", () => {
  const repos = many(100, (index) => ({
    repo: `${"r".repeat(70)}/${String(index).padStart(3, "0")}`,
  }));
  const notes = Array.from({ length: 5 }, (_, index) => `${index} ${"n".repeat(150)}`);
  const dropped = digest(repos, { maxTokens: 500, notes });
  assert.ok(dropped.tokens <= 500);
  assert.deepEqual(dropped.doc.repos, []);
  assert.equal(dropped.doc.repos_more, 100);
  assert.equal(dropped.doc.over_budget, undefined);

  const wide = Array.from({ length: 5 }, (_, index) => `${index} ${"ñ€".repeat(80)}`);
  const minimal = digest(repos, { maxTokens: 500, notes: wide, cursor: 7, cursorReset: true });
  assert.ok(minimal.tokens <= 500, String(minimal.tokens));
  assert.deepEqual(Object.keys(minimal.doc), [
    "v",
    "kind",
    "day",
    "generated_at",
    "cursor",
    "cursor_reset",
    "cursor_truncated",
    "requiresResponse",
    "requestsWork",
    "totals",
    "notes_more",
    "omitted",
    "action",
    "over_budget",
  ]);
  assert.equal(minimal.doc.over_budget, true);
  assert.equal(minimal.doc.cursor_reset, true);
  assert.equal(minimal.doc.notes_more, 5);
  assert.equal(minimal.doc.omitted.count, 100);
});

void test("the repos header lists the top 10 by count, then by name", () => {
  const rows = [
    ...many(3, () => ({ repo: "z/z" })),
    ...many(12, (index) => ({ repo: `r/${String(index).padStart(2, "0")}`, item: "I9" })),
    row({ repo: null, plan: "orphan" }),
  ];
  const { doc } = digest(rows);
  assert.deepEqual((doc.repos as unknown[])[0], ["z/z", 3]);
  assert.deepEqual((doc.repos as unknown[])[1], ["(unknown)", 1]);
  assert.equal((doc.repos as unknown[]).length, 10);
  assert.equal(doc.repos_more, 4);
});

void test("--repo lifts top-k, never the budget, and (unknown) selects plans without a repo", () => {
  const rows = [
    ...many(30, () => ({ repo: "acme/api" })),
    ...many(5, () => ({ repo: "acme/web", item: "I7" })),
  ];
  const api = digest(rows, { repo: "acme/api" });
  assert.equal(api.doc.items.length, 30);
  assert.ok(api.doc.items.every((item) => item.repo === "acme/api"));
  assert.equal(api.doc.totals.exceptions, 35);
  assert.equal(api.doc.omitted.count, 0);
  const tight = digest(rows, { repo: "acme/api", maxTokens: 800 });
  assert.ok(tight.tokens <= 800);
  assert.equal(tight.doc.items.length + tight.doc.omitted.count, 30);
  assert.ok(String(tight.doc.action).includes(" --repo acme/api for the "));
  assert.ok(String(tight.doc.action).startsWith("rerun supervise digest --full --after "));
  const orphan = digest([row({ repo: null }), row({ item: "I2" })], { repo: "(unknown)" });
  assert.deepEqual(
    orphan.doc.items.map((item) => item.repo),
    [null],
  );
});

void test("--full lifts top-k and pages with --after: ranks continue", () => {
  const rows = many(45);
  const full = digest(rows, { full: true });
  assert.equal(full.doc.items.length, 45);
  const page = digest(rows, { full: true, after: 40 });
  assert.deepEqual(
    page.doc.items.map((item) => item.rank),
    [41, 42, 43, 44, 45],
  );
  assert.equal(page.doc.omitted.count, 0);
});

void test("cursor, reset and note signals show even when there is no exception", () => {
  const notes = ["the observer cursor is full; 3 exception(s) stay unnumbered"];
  const { doc } = digest([], {
    cursor: 12,
    cursorReset: true,
    cursorTruncated: true,
    notes,
    unobserved: 4,
  });
  assert.equal(doc.cursor, 12);
  assert.equal(doc.cursor_reset, true);
  assert.equal(doc.cursor_truncated, true);
  assert.deepEqual(doc.notes, notes);
  assert.equal(doc.notes_more, 0);
  assert.deepEqual(doc.items, []);
  assert.deepEqual(doc.totals.byKind, { unobserved: 4 });
  assert.equal(doc.totals.exceptions, 0);
});

void test("notes: the first 5, each cut to 160 code points, and a count of the rest", () => {
  const notes = Array.from({ length: 8 }, (_, index) => `${index}${"x".repeat(200)}`);
  const { doc } = digest([], { notes });
  const shownNotes = doc.notes as string[];
  assert.equal(shownNotes.length, 5);
  assert.ok(shownNotes.every((note) => Array.from(note).length === 160 && note.endsWith("…")));
  assert.equal(doc.notes_more, 3);
});

void test("byKind follows severity order, unobserved last", () => {
  const rows = [
    row({ kind: "stalled" }),
    row({ kind: "unparsed", item: null, thread: null }),
    row({ kind: "failed", item: "I3" }),
  ];
  const { doc } = digest(rows, { unobserved: 2 });
  assert.deepEqual(Object.keys(doc.totals.byKind), ["unparsed", "failed", "stalled", "unobserved"]);
});

const worstThread = (index: number) => `${String(index).padStart(4, "0")}${"t".repeat(196)}`;

function fleetRows(repos: number, perRepo: number, worst: boolean): DigestRow[] {
  const rows: DigestRow[] = [];
  for (let index = 0; index < repos; index++)
    for (let item = 0; item < perRepo; item++)
      rows.push(
        row({
          kind: DIGEST_KINDS[(index + item) % DIGEST_KINDS.length] ?? "stalled",
          new: true,
          deferred: worst,
          repo: worst
            ? `${"o".repeat(38)}/${"r".repeat(37)}${String(index).padStart(4, "0")}`
            : `org${index % 7}/repo-${index}`,
          plan: worst ? `${"p".repeat(56)}${String(index).padStart(4, "0")}` : `plan-${index}`,
          item: worst ? `I${"9".repeat(38)}${item}` : `I${item + 1}`,
          thread: worst ? worstThread(index * perRepo + item) : `thread-${index}-${item}`,
          owner: worst ? "w".repeat(200) : `coordinator-${index % 14}`,
          since: "2026-12-21T09:12:00.000000+00:00",
          ...(worst && item === 0 ? { dir: "d".repeat(100) } : {}),
        }),
      );
  return rows;
}

function measure(label: string, built: ReturnType<typeof digest>) {
  const sample = {
    label,
    bytes: Buffer.byteLength(built.text),
    tokens: built.tokens,
    tokens_chars4: Math.ceil(built.text.length / 4),
    items: built.doc.items.length,
    omitted: built.doc.omitted.count,
  };
  const out = process.env.AO_DIGEST_MEASURE;
  if (out !== undefined && out !== "")
    writeFileSync(out, JSON.stringify(sample) + "\n", { flag: "a" });
  return sample;
}

void test("100 repos: the worst-case and typical digests stay within 4000 tokens", (t) => {
  const notes = Array.from({ length: 64 }, (_, index) => `${index} ${"€".repeat(200)}`);
  const header = {
    dirs: 64,
    plans: 100,
    repos: 100,
    unobserved: 100,
    notes,
    cursor: Number.MAX_SAFE_INTEGER,
  };
  const cases = [
    [
      "worst, top_k 20",
      digest(fleetRows(100, 3, true), { ...header, cursorReset: true, cursorTruncated: true }),
    ],
    ["worst, top_k 50", digest(fleetRows(100, 3, true), { ...header, topK: 50 })],
    [
      "typical, 37 exceptions",
      digest(fleetRows(37, 1, false), { plans: 100, repos: 100, unobserved: 3, cursor: 1842 }),
    ],
    ["quiet", digest([], { plans: 100, repos: 100, cursor: 1842 })],
  ] as const;
  for (const [label, built] of cases) {
    const sample = measure(label, built);
    t.diagnostic(JSON.stringify(sample));
    assert.ok(sample.tokens <= 4000, `${label}: ${sample.tokens}`);
  }
  assert.equal(cases[0][1].doc.items.length + cases[0][1].doc.omitted.count, 300);
  assert.equal(cases[2][1].doc.items.length, 20);
});

const kinds = fc.constantFrom(...DIGEST_KINDS);
const text = fc.oneof(
  fc.string({ maxLength: 90 }),
  fc.constantFrom("a", "b", "\u{1F600}", "\uFFFF", "é"),
);
const rowArb = fc.record({
  kind: kinds,
  new: fc.boolean(),
  repo: fc.option(text, { nil: null }),
  plan: fc.option(text, { nil: null }),
  item: fc.option(text, { nil: null }),
  thread: fc.option(text, { nil: null }),
  owner: fc.option(text, { nil: null }),
  since: fc.option(fc.constantFrom("2026-12-21T08:00:00Z", "2026-12-21T09:00:00Z"), { nil: null }),
  n: fc.constant(null),
});

void test("properties: within budget and k, every row counted, ranks total, input order irrelevant", () => {
  fc.assert(
    fc.property(
      fc.array(rowArb, { maxLength: 80 }),
      fc.integer({ min: 500, max: 4000 }),
      fc.integer({ min: 1, max: 50 }),
      fc.boolean(),
      (rows, maxTokens, topK, full) => {
        const built = digest(rows, { maxTokens, topK, full });
        assert.ok(built.tokens <= maxTokens);
        assert.equal(built.tokens, digestTokens(built.text));
        if (!full) assert.ok(built.doc.items.length <= topK);
        const exceptions = Number(built.doc.totals.exceptions);
        assert.equal(built.doc.items.length + built.doc.omitted.count, exceptions);
        assert.equal(built.doc.requiresResponse, false);
        assert.equal(built.doc.requestsWork, false);
        built.doc.items.forEach((item, index) => assert.equal(item.rank, index + 1));
        assert.equal(digest([...rows].reverse(), { maxTokens, topK, full }).text, built.text);
      },
    ),
    { numRuns: 60, seed: 615 },
  );
});
