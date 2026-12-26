import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBoard, runSnapshot, runTick, type BoardEnv } from "./entry.ts";
import { emptyPage, pad, runCases, snap, tick, type Case } from "./harness.process.test.ts";

// Real state: `snapshot --from t3` over non-empty listings (stdout and the atomic `--out` write)
// and `tick` over listings and snapshots, each against the real orch.py on an identical sandbox.
const thread = (
  id: unknown,
  status: unknown = "running",
  at: unknown = "2026-12-01T10:00:00Z",
) => ({
  threadId: id,
  status,
  updatedAt: at,
});
const listing = (threads: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ threads, nextCursor: null, total: threads.length, ...extra });
const one = listing([thread("t-1")]);
const files = (text: string, name = "l.json"): Partial<Case> => ({ files: { [name]: text } });
const root = process.getuid?.() === 0;

const real = (assets: string): Partial<Case> => ({
  ...files(one),
  home: { "assets.yaml": assets, "plans/x.md": "# x\n", "ledger.jsonl": "{}\n" },
});

const cases: Case[] = [
  snap("real host: to stdout", ["--from", "t3", "l.json"], real("providers: []\n")),
  snap("real host: written to a file", ["--from", "t3", "l.json", "--out", "s.json"], {
    ...real("preferences: {board: {thread_id_max_chars: 200}}\n"),
    mutates: true,
  }),
  snap("real host: another owner id length", ["--from", "t3", "l.json", "--out", "s.json"], {
    ...real("preferences: {board: {thread_id_max_chars: 5}}\n"),
    defers: true,
  }),
  snap("real host: an unmodelled assets section", ["--from", "t3", "l.json", "--out", "s.json"], {
    ...real("adapters: {snapshot: codex}\n"),
    defers: true,
  }),
  snap("real host: policy overrides Board", ["--from", "t3", "l.json", "--out", "s.json"], {
    ...real("providers: []\n"),
    files: { "l.json": one, ".agents/orchestration.md": "- Board: {language: es}\n" },
    defers: true,
  }),
  snap("one running thread", ["--from", "t3", "l.json"], files(one)),
  snap("every status", ["--from=t3", "l.json"], {
    ...files(
      listing(
        [
          "preparing",
          "starting",
          "queued",
          "running",
          "waiting",
          "idle",
          "completed",
          "failed",
          "interrupted",
          "cancelled",
          "rolled_back",
          "weird",
          "constructor",
          "toString",
          5,
          null,
        ].map((status, at) => thread(`t-${at}`, status)),
      ),
    ),
  }),
  snap("a thread without a status", ["--from", "t3", "l.json"], {
    ...files(
      listing([{ threadId: "t-1", updatedAt: "2026-12-01T10:00:00Z" }, { threadId: "t-2" }]),
    ),
  }),
  snap("background tasks", ["--from", "t3", "l.json"], {
    ...files(
      listing([
        { ...thread("a"), pendingBackgroundTasks: [] },
        { ...thread("b"), pendingBackgroundTasks: [{ awaited: false }] },
        { ...thread("c"), pendingBackgroundTasks: [{ awaited: true }] },
        { ...thread("d"), pendingBackgroundTasks: [{ awaited: 1 }, "x", null] },
        { ...thread("e"), pendingBackgroundTasks: "x" },
        { ...thread("f"), blockedOnThreadWait: true },
        { ...thread("g"), blockedOnThreadWait: 1 },
        { ...thread("h", "completed"), pendingBackgroundTasks: [{}] },
      ]),
    ),
  }),
  snap("invalid rows are counted", ["--from", "t3", "l.json"], {
    ...files(
      listing([
        thread("good"),
        thread("two words"),
        thread(""),
        thread(5),
        thread(null),
        thread("a,b"),
        thread("a|b"),
        thread("x".repeat(201)),
        thread("x".repeat(200)),
        { status: "running", updatedAt: "2026-12-01T10:00:00Z" },
        "text",
        7,
        null,
        [],
        thread("bad-stamp", "running", "yesterday"),
        thread("no-zone", "running", "2026-12-01T10:00:00"),
        thread("date-only", "running", "2026-12-01"),
        thread("lowercase", "running", "2026-12-01T10:00:00z"),
        thread("number", "running", 1764583200),
        thread("boolean", "running", true),
        thread("list", "running", ["2026-12-01T10:00:00Z"]),
      ]),
    ),
  }),
  snap("timestamp forms", ["--from", "t3", "l.json"], {
    ...files(
      listing(
        [
          "2026-12-01T10:00:00Z",
          "2026-12-01T10:00:00+05:30",
          "2026-12-01T10:00:00.123456-02:00",
          "2026-12-01 10:00:00+00:00",
          "20261201T100000Z",
          "2026-12-01T24:00:00Z",
          "2026-12-01T10:00:00.5Z",
          "2026-02-30T10:00:00Z",
          "2026-12-01T25:00:00Z",
          null,
        ].map((at, index) => thread(`s-${index}`, "idle", at)),
      ),
    ),
  }),
  snap("missing activity", ["--from", "t3", "l.json"], {
    ...files(listing([{ threadId: "a", status: "idle" }, { threadId: "b" }])),
  }),
  snap("duplicates keep the freshest", ["--from", "t3", "l.json"], {
    ...files(
      listing([
        thread("a", "idle", "2026-12-01T10:00:00Z"),
        thread("b", "idle", "2026-12-01T10:00:00Z"),
        thread("a", "running", "2026-12-01T11:00:00Z"),
        thread("b", "failed", "2026-12-01T09:00:00Z"),
        thread("c", "idle", "2026-12-01T10:00:00Z"),
        thread("c", "failed", "2026-12-01T10:00:00+00:00"),
        thread("d", "idle", null),
        thread("d", "failed", "garbage"),
        thread("e", "idle", "garbage"),
        thread("e", "failed", null),
        thread("f", "idle", "2026-12-01T10:00:00Z"),
        thread("f", "failed", "garbage"),
        thread("g", "idle", "2026-12-01T12:00:00+00:00"),
        thread("g", "failed", "2026-12-01T10:00:00-02:00"),
      ]),
    ),
  }),
  snap("prototype keys", ["--from", "t3", "l.json"], {
    ...files(
      '{"threads":[{"threadId":"__proto__","status":"constructor","updatedAt":"2026-12-01T10:00:00Z"},' +
        '{"threadId":"constructor","status":"__proto__","updatedAt":"2026-12-01T10:00:00Z"},' +
        '{"threadId":"hasOwnProperty","status":"running","updatedAt":"2026-12-01T10:00:00Z"},' +
        '{"threadId":"toString","status":"idle","updatedAt":"2026-12-01T10:00:00Z","__proto__":{"threadId":"x"}}],' +
        '"nextCursor":null,"total":4}',
    ),
  }),
  snap("prototype listing key", ["--from", "t3", "l.json"], {
    ...files('{"__proto__":{"threads":[]},"nextCursor":null,"total":0}'),
  }),
  snap("duplicate JSON keys", ["--from", "t3", "l.json"], {
    ...files('{"threads":[{"threadId":"a"}],"threads":[],"nextCursor":null,"total":0}'),
  }),
  snap("structured content", ["--from", "t3", "l.json"], {
    ...files(`{"structuredContent":${one}}`),
  }),
  snap("structured content with a cursor", ["--from", "t3", "l.json"], {
    ...files(`{"cursor":0,"structuredContent":${one}}`),
  }),
  snap("structured content that is null", ["--from", "t3", "l.json"], {
    ...files('{"structuredContent":null,"threads":[]}'),
  }),
  snap("two pages in a chain", ["--from", "t3", "a.json", "b.json"], {
    files: {
      "a.json": JSON.stringify({ cursor: 0, threads: [thread("a")], nextCursor: 5 }),
      "b.json": JSON.stringify({ cursor: 5, threads: [thread("b")], nextCursor: null }),
    },
  }),
  snap("two pages out of order", ["--from", "t3", "b.json", "a.json"], {
    files: {
      "a.json": JSON.stringify({ cursor: 0, threads: [thread("a")], nextCursor: 5 }),
      "b.json": JSON.stringify({ cursor: 5, threads: [thread("b")], nextCursor: null }),
    },
  }),
  snap("same thread on two pages", ["--from", "t3", "a.json", "b.json"], {
    files: {
      "a.json": JSON.stringify({
        cursor: 0,
        threads: [thread("a", "idle", "2026-12-01T09:00:00Z")],
        nextCursor: 5,
      }),
      "b.json": JSON.stringify({ cursor: 5, threads: [thread("a")], nextCursor: null }),
    },
  }),
  snap("a missing page", ["--from", "t3", "a.json"], {
    files: { "a.json": JSON.stringify({ cursor: 0, threads: [thread("a")], nextCursor: 5 }) },
  }),
  snap("a missing page with an invalid row", ["--from", "t3", "a.json"], {
    files: {
      "a.json": JSON.stringify({ cursor: 0, threads: [thread("a"), thread("a b")], nextCursor: 5 }),
    },
  }),
  snap("an invalid row on a complete listing", ["--from", "t3", "l.json"], {
    ...files(listing([thread("a"), thread("a b")])),
  }),
  snap("one page twice", ["--from", "t3", "l.json", "l.json"], {
    ...files(listing([thread("a")], { cursor: 0 })),
  }),
  snap("without a next cursor", ["--from", "t3", "l.json"], {
    ...files('{"threads":[],"total":0}'),
  }),
  snap("total that is not the count", ["--from", "t3", "l.json"], {
    ...files(listing([thread("a")], { total: 2 })),
  }),
  snap("total that is a boolean", ["--from", "t3", "l.json"], {
    ...files(listing([thread("a")], { total: true })),
  }),
  snap("total that is a string", ["--from", "t3", "l.json"], {
    ...files(listing([thread("a")], { total: "1" })),
  }),
  snap("negative cursor", ["--from", "t3", "l.json"], { ...files(listing([], { cursor: -1 })) }),
  snap("string cursor", ["--from", "t3", "l.json"], { ...files(listing([], { cursor: "0" })) }),
  snap("next cursor behind the cursor", ["--from", "t3", "l.json"], {
    ...files(listing([], { cursor: 3, nextCursor: 3 })),
  }),
  snap("next cursor that is a string", ["--from", "t3", "l.json"], {
    ...files(listing([], { cursor: 0, nextCursor: "5" })),
  }),
  snap("pages that repeat a cursor", ["--from", "t3", "l.json", "l.json"], {
    ...files(listing([], { cursor: 0 })),
  }),
  snap("chain that skips a cursor", ["--from", "t3", "a.json", "b.json"], {
    files: {
      "a.json": JSON.stringify({ cursor: 0, threads: [], nextCursor: 5 }),
      "b.json": JSON.stringify({ cursor: 6, threads: [], nextCursor: null }),
    },
  }),
  snap("chain that goes backwards", ["--from", "t3", "a.json", "b.json", "c.json"], {
    files: {
      "a.json": JSON.stringify({ cursor: 0, threads: [], nextCursor: 5 }),
      "b.json": JSON.stringify({ cursor: 5, threads: [], nextCursor: 2 }),
      "c.json": JSON.stringify({ cursor: 2, threads: [], nextCursor: null }),
    },
  }),
  snap("no threads array", ["--from", "t3", "l.json"], { ...files('{"items":[]}') }),
  snap("threads that is an object", ["--from", "t3", "l.json"], { ...files('{"threads":{}}') }),
  snap("listing that is a list", ["--from", "t3", "l.json"], { ...files("[]") }),
  snap("listing that is a string", ["--from", "t3", "l.json"], { ...files('"x"') }),
  snap("structured content that is a number", ["--from", "t3", "l.json"], {
    ...files('{"structuredContent":5,"threads":[]}'),
  }),
  snap("second page without threads", ["--from", "t3", "l.json", "m.json"], {
    files: { "l.json": one, "m.json": "{}" },
  }),
  snap("missing second page", ["--from", "t3", "l.json", "m.json"], { ...files(one) }),
  snap("many threads", ["--from", "t3", "l.json"], {
    ...files(
      listing(
        Array.from({ length: 300 }, (_, index) =>
          thread(`thread-${index}`, index % 2 === 0 ? "running" : "idle"),
        ),
      ),
    ),
  }),

  snap("write a new file", ["--from", "t3", "l.json", "--out", "out.json"], {
    ...files(one),
    mutates: true,
  }),
  snap("write a new file glued", ["--from=t3", "l.json", "--out=out.json"], {
    ...files(one),
    mutates: true,
  }),
  snap("write below a folder", ["--from", "t3", "l.json", "--out", "sub/out.json"], {
    files: { "l.json": one, "sub/keep.txt": "keep\n" },
    mutates: true,
  }),
  snap("write with notes", ["--from", "t3", "l.json", "--out", "out.json"], {
    ...files(listing([thread("a"), thread("a b"), thread("a")])),
    mutates: true,
  }),
  snap("write a partial listing", ["--from", "t3", "l.json", "--out", "out.json"], {
    ...files(listing([thread("a")], { nextCursor: 4 })),
    mutates: true,
  }),
  snap("replace a file", ["--from", "t3", "l.json", "--out", "out.json"], {
    files: { "l.json": one, "out.json": "old\n" },
    chmods: { "out.json": 0o644 },
    mutates: true,
  }),
  snap("replace the listing itself", ["--from", "t3", "l.json", "--out", "l.json"], {
    ...files(one),
    mutates: true,
  }),
  snap("replace a link to a file", ["--from", "t3", "l.json", "--out", "out.json"], {
    files: { "l.json": one, "real.txt": "real\n" },
    links: { "out.json": "real.txt" },
    mutates: true,
  }),
  snap("replace a dangling link", ["--from", "t3", "l.json", "--out", "out.json"], {
    ...files(one),
    links: { "out.json": "no-such-target" },
    mutates: true,
  }),
  snap("write under a private umask", ["--from", "t3", "l.json", "--out", "out.json"], {
    ...files(one),
    umask: 0o077,
    mutates: true,
  }),
  snap("write under an open umask", ["--from", "t3", "l.json", "--out", "out.json"], {
    ...files(one),
    umask: 0o000,
    mutates: true,
  }),
  snap("write into a missing folder", ["--from", "t3", "l.json", "--out", "no/such/out.json"], {
    ...files(one),
  }),
  snap("write over a folder", ["--from", "t3", "l.json", "--out", "dir"], {
    ...files(one),
    dirs: ["dir"],
  }),
  snap("write over a non-empty folder", ["--from", "t3", "l.json", "--out", "dir"], {
    files: { "l.json": one, "dir/x": "x" },
  }),
  snap("write below a file", ["--from", "t3", "l.json", "--out", "file/out.json"], {
    files: { "l.json": one, file: "x" },
  }),
  snap("an unreadable listing beside out", ["--from", "t3", "missing.json", "--out", "out.json"]),
  snap("a listing without threads beside out", ["--from", "t3", "l.json", "--out", "out.json"], {
    ...files("{}"),
  }),

  snap("write to a folder with a trailing slash", ["--from", "t3", "l.json", "--out", "dir/"], {
    ...files(one),
    dirs: ["dir"],
    defers: true,
  }),
  snap("write with a dot segment", ["--from", "t3", "l.json", "--out", "./out.json"], {
    ...files(one),
    defers: true,
  }),
  snap("write with a parent segment", ["--from", "t3", "l.json", "--out", "sub/../out.json"], {
    ...files(one),
    dirs: ["sub"],
    defers: true,
  }),
  snap("write with a double slash", ["--from", "t3", "l.json", "--out", "sub//out.json"], {
    ...files(one),
    dirs: ["sub"],
    defers: true,
  }),
  snap("write to a tilde path", ["--from", "t3", "l.json", "--out", "~/out.json"], {
    ...files(one),
    defers: true,
  }),
  snap("a float total", ["--from", "t3", "l.json"], {
    ...files('{"threads":[],"nextCursor":null,"total":0.0}'),
    defers: true,
  }),
  snap("an exponent total", ["--from", "t3", "l.json"], {
    ...files('{"threads":[],"nextCursor":null,"total":0e0}'),
    defers: true,
  }),
  snap("a huge cursor", ["--from", "t3", "l.json"], {
    ...files('{"threads":[],"nextCursor":12345678901234567890,"total":0,"cursor":0}'),
    defers: true,
  }),
  snap("a huge number in a thread", ["--from", "t3", "l.json"], {
    ...files('{"threads":[{"threadId":"a","x":12345678901234567890}],"nextCursor":null,"total":1}'),
    defers: true,
  }),
  snap("NaN", ["--from", "t3", "l.json"], {
    ...files('{"threads":[],"nextCursor":null,"total":NaN}'),
    defers: true,
  }),
  snap("a non-ASCII ID", ["--from", "t3", "l.json"], {
    ...files(listing([thread("caf\u00e9")])),
    defers: true,
  }),
  snap("an ID with a newline", ["--from", "t3", "l.json"], {
    ...files(listing([thread("a\nb")])),
    defers: true,
  }),
  snap("a non-ASCII activity", ["--from", "t3", "l.json"], {
    ...files(listing([thread("a", "idle", "2026-12-01T10:00:00\u00a0Z")])),
    defers: true,
  }),
  snap("a zone letter inside the activity", ["--from", "t3", "l.json"], {
    ...files(listing([thread("a", "idle", "2026-12-01Z10:00:00+00:00")])),
    defers: true,
  }),
  snap("a T3 listing passed as a Codex rollout", ["--from", "codex", "l.json"], files(one)),
  snap("a listing above the size cap", ["--from", "t3", "l.json"], {
    ...files(pad(one, 1_100_000)),
    defers: true,
  }),
  snap("a listing with a byte order mark", ["--from", "t3", "l.json"], {
    ...files("\ufeff" + one),
    defers: true,
  }),
  snap("a listing that is a link", ["--from", "t3", "link.json"], {
    ...files(one, "real.json"),
    links: { "link.json": "real.json" },
    defers: true,
  }),
  snap("a listing reached through a link and '..'", ["--from", "t3", "link/../l.json"], {
    files: { "l.json": emptyPage, "real/l.json": emptyPage, "real/child/keep": "" },
    links: { link: "real/child" },
    defers: true,
  }),
  snap("a listing in /dev/zero", ["--from", "t3", "/dev/zero"], { defers: true }),
  snap("a listing that is a socket-like device", ["--from", "t3", "/dev/null"], { defers: true }),
  snap("positionals split by out", ["--from", "t3", "l.json", "--out", "o.json", "extra"], {
    ...files(one),
    defers: true,
  }),
];
if (!root)
  cases.push(
    snap("write below a read-only folder", ["--from", "t3", "l.json", "--out", "ro/out.json"], {
      ...files(one),
      dirs: ["ro"],
      chmods: { ro: 0o555 },
    }),
    snap("an unreadable listing", ["--from", "t3", "l.json"], {
      ...files(one),
      chmods: { "l.json": 0 },
      defers: true,
    }),
  );

const state = (text: string): Partial<Case> => ({ files: { "s.json": text } });
const threadsOnly = JSON.stringify({ threads: [{ id: "a", status: "idle" }] });

cases.push(
  tick("T3 listing without a plans folder", ["--from", "t3", "l.json"], files(one)),
  tick("T3 listing with an owner", ["--from", "t3", "l.json", "--mine", "owner-1"], files(one)),
  tick("T3 listing with a plans folder flag", ["--from", "t3", "l.json", "--plans-dir", "p"], {
    ...files(one),
  }),
  tick("two T3 listings", ["--from", "t3", "a.json", "b.json"], {
    files: { "a.json": one, "b.json": listing([thread("b")]) },
  }),
  tick("T3 listing without threads", ["--from", "t3", "l.json"], files("{}")),
  tick("T3 listing that is a list", ["--from", "t3", "l.json"], files("[]")),
  tick("second T3 listing without threads", ["--from", "t3", "a.json", "b.json"], {
    files: { "a.json": one, "b.json": "{}" },
  }),
  tick("second T3 listing missing", ["--from", "t3", "a.json", "b.json"], files(one, "a.json")),
  tick("first T3 listing without threads, second missing", ["--from", "t3", "a.json", "b.json"], {
    ...files("{}", "a.json"),
  }),
  tick("snapshot with threads", ["--snapshot", "s.json"], state(threadsOnly)),
  tick("snapshot with threads and an owner", ["--snapshot", "s.json", "--mine", "o"], {
    ...state(threadsOnly),
  }),
  tick("snapshot with a listing key", ["--snapshot", "s.json"], {
    ...state('{"threads": [], "listing": {"coverage": "partial"}}'),
  }),
  tick("snapshot with invalid rows", ["--snapshot", "s.json"], {
    ...state('{"threads": [5, null, {"id": "a b"}, {"id": "a"}, {"id": "a"}]}'),
  }),
  tick("snapshot without threads", ["--snapshot", "s.json"], state('{"x": 1}')),
  tick("snapshot that is a list", ["--snapshot", "s.json"], state("[]")),
  tick("snapshot that is null", ["--snapshot", "s.json"], state("null")),
  tick(
    "snapshot with threads that is an object",
    ["--snapshot", "s.json"],
    state('{"threads": {}}'),
  ),
  tick(
    "snapshot with threads that is a string",
    ["--snapshot", "s.json"],
    state('{"threads": "x"}'),
  ),
  tick("snapshot with a prototype key", ["--snapshot", "s.json"], {
    ...state('{"__proto__": {"threads": []}}'),
  }),
  tick("snapshot with an inherited-looking key", ["--snapshot", "s.json"], {
    ...state('{"constructor": {"threads": []}, "threads": []}'),
  }),
  tick("snapshot with a float", ["--snapshot", "s.json"], {
    ...state('{"threads": [], "n": 1.5}'),
    defers: true,
  }),
  tick("snapshot with a plans file", ["--snapshot", "s.json", "--plans-dir", "p"], {
    files: { "s.json": threadsOnly, p: "x" },
    defers: true,
  }),
  tick("T3 listing that is a link", ["--from", "t3", "link.json"], {
    ...files(one, "real.json"),
    links: { "link.json": "real.json" },
    defers: true,
  }),
  tick("snapshot that is a link", ["--snapshot", "link.json"], {
    ...files(threadsOnly, "real.json"),
    links: { "link.json": "real.json" },
    defers: true,
  }),
);

await runCases(cases);

// A NUL byte cannot reach the oracle's argv, so the port must hand every such request over.
const nul = "a\u0000b";
const quiet = mkdtempSync(join(tmpdir(), "board-nul-"));
const env: BoardEnv = { cwd: quiet, assetsPath: join(quiet, "assets.yaml"), home: quiet };
const nulCases: [string, typeof runSnapshot, string[]][] = [
  ["snapshot listing", runSnapshot, ["--from", "t3", nul]],
  ["snapshot out", runSnapshot, ["--from", "t3", "l.json", "--out", nul]],
  ["snapshot harness", runSnapshot, ["--from", nul, "l.json"]],
  ["tick listing", runTick, ["--from", "t3", nul]],
  ["tick snapshot", runTick, ["--snapshot", nul]],
  ["tick owner", runTick, ["--mine", nul, "--snapshot", "s.json"]],
  ["tick plans folder", runTick, ["--snapshot", "s.json", "--plans-dir", nul]],
  ["board owner", runBoard, ["--mine", nul]],
  ["board plans folder", runBoard, ["--plans-dir", nul]],
];
for (const [name, command, args] of nulCases)
  await test(`NUL byte in ${name} defers`, () => {
    const result = command(args, env);
    assert.deepEqual(result.status, "defer");
    assert.ok(!JSON.stringify(result).includes("handler failed"));
  });
rmSync(quiet, { recursive: true, force: true });
