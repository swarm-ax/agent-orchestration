import assert from "node:assert/strict";
import { test } from "node:test";

import { runCli, type CliDeps } from "./cli.ts";
import { createGitHub } from "./github.ts";
import { restStubs } from "./wait-fixture.ts";

const HEAD = "a".repeat(40);
const WAIT = `next: run in background: node engine/tooling/land-queue/cli.ts wait 5 --head ${HEAD} (stop watching #5 in other PR-watch tools)`;
const ENQUEUED = `enqueued: #5 head=${HEAD} label=land`;
const NAMES = ["validate", "typescript", "Native engine (ubuntu-22.04)"];

type Json = Record<string, unknown>;
const check = (id: number, name: string, over: Json = {}): Json => ({
  id,
  name,
  head_sha: HEAD,
  status: "completed",
  conclusion: "success",
  completed_at: "2026-01-01T00:00:00Z",
  html_url: `https://github.com/o/r/actions/runs/${id}/job/1`,
  ...over,
});
const green = NAMES.map((name, index) => check(index + 1, name));
const others = (count: number) =>
  Array.from({ length: count }, (_, index) => check(index + 1000, `other-${index}`));

type Setup = Partial<{
  checks: Json[];
  answer: (page: number) => unknown;
  pull: Json;
  required: string[];
}>;

function forge({ checks = green, answer, pull = {}, required }: Setup = {}) {
  const [reads, writes, lines]: [string[], string[], string[]] = [[], [], []];
  const found = {
    number: 5,
    title: "t",
    body: null,
    state: "open",
    draft: false,
    head: { sha: HEAD, ref: "branch-5", repo: { full_name: "o/r" } },
    base: { ref: "main", sha: "b".repeat(40) },
    labels: [],
    ...pull,
  };
  const github = createGitHub({
    repo: "o/r",
    token: "test-token",
    retryBudgetMs: 0,
    transport: (url, init) => {
      const { pathname, search, searchParams } = new URL(url);
      const path = pathname.replace("/repos/o/r/", "") + search;
      if (init.method !== "GET") {
        writes.push(`${init.method} ${path}`);
        return Promise.resolve(Response.json({}));
      }
      reads.push(path);
      const page = Number(searchParams.get("page"));
      if (path.startsWith("commits/"))
        return Promise.resolve(
          Response.json(
            answer?.(page) ?? {
              total_count: checks.length,
              check_runs: checks.slice((page - 1) * 100, page * 100),
            },
          ),
        );
      if (path.startsWith("actions/")) return Promise.resolve(Response.json({ workflow_runs: [] }));
      return Promise.resolve(Response.json(path.includes("/comments") ? [] : found));
    },
  });
  const deps: CliDeps = {
    env: {},
    runCheck: () => "b".repeat(40),
    github: { ...github, overlapPulls: restStubs.overlapPulls },
    readState: () => null,
    repo: "o/r",
    requiredPrChecks: required,
    out: (line) => void lines.push(line),
    sleep: () => Promise.resolve(),
    now: () => 0,
  };
  const run = (...extra: string[]) => runCli(["enqueue", "5", "--head", HEAD, ...extra], deps);
  const checkReads = () => reads.filter((path) => path.startsWith("commits/"));
  return { run, github, reads, writes, lines, checkReads };
}

const WOKEN = [
  `POST statuses/${HEAD}`,
  "PATCH pulls/5",
  "POST issues/5/labels",
  "POST actions/workflows/land-queue.yml/dispatches",
];

void test("enqueue accepts green PR checks without a note", async () => {
  const f = forge();
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.lines.slice(0, -1), [
    ENQUEUED,
    "dispatched: land-queue.yml ref=main",
    WAIT,
    "overlap: no overlaps for #5",
  ]);
  assert.match(f.lines.at(-1) ?? "", /^stale-main: unavailable \(/u);
  assert.deepEqual(f.writes, WOKEN);
  // Read once before land-check and once again before publishing.
  const read = `commits/${HEAD}/check-runs?per_page=100&page=1`;
  assert.deepEqual(f.checkReads(), [read, read]);
});

void test("enqueue accepts unfinished or missing checks with a note", async () => {
  const rerun = check(50, "validate", {
    status: "in_progress",
    conclusion: null,
    completed_at: null,
  });
  const failed = check(1, "validate", { conclusion: "failure" });
  const f = forge({ checks: [failed, rerun, check(2, "typescript", { status: "queued" })] });
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.lines.slice(0, -1), [
    ENQUEUED,
    "note: #5 required PR checks pending (validate=in_progress, typescript=queued, Native engine (ubuntu-22.04)=missing); queue will wait for green checks",
    "dispatched: land-queue.yml ref=main",
    WAIT,
    "overlap: no overlaps for #5",
  ]);
  assert.match(f.lines.at(-1) ?? "", /^stale-main: unavailable \(/u);
  assert.deepEqual(f.writes, WOKEN);
});

void test("enqueue rejects a required check that did not succeed, writing nothing", async () => {
  const bad = [
    "failure",
    "timed_out",
    "cancelled",
    "action_required",
    "stale",
    "skipped",
    "neutral",
    null,
  ];
  for (const conclusion of bad) {
    const f = forge({ checks: [check(77, "validate", { conclusion }), green[1] ?? {}] });
    assert.equal(await f.run(), 1, String(conclusion));
    assert.equal(f.lines.length, 2);
    assert.match(f.lines[0] ?? "", /^rejected: #5 pr-checks-failed \(validate=/u);
    const skipped = conclusion === "skipped" || conclusion === "neutral";
    const hint = skipped ? "PR CI did not run on" : "gh run rerun 77 --failed --repo o/r";
    const next = f.lines[1] ?? "";
    assert.ok(next.startsWith("next: ") && next.includes(hint), next);
    assert.deepEqual(f.writes, []);
    assert.ok(!f.reads.some((path) => path.startsWith("actions/")));
  }
});

void test("enqueue ignores other checks and honours a configured list", async () => {
  const lint = check(9, "lint", { conclusion: "failure" });
  assert.equal(await forge({ checks: [...green, lint] }).run(), 0);
  const custom = forge({ checks: [...green, lint], required: ["lint"] });
  assert.equal(await custom.run(), 1);
  assert.match(custom.lines[0] ?? "", /\(lint=failure /u);
  assert.equal(await forge({ checks: [check(1, "docs")], required: ["docs"] }).run(), 0);
});

void test("admission rejects before any check run is read", async () => {
  const stale = { sha: "b".repeat(40), ref: "branch-5", repo: { full_name: "o/r" } };
  for (const pull of [{ draft: true }, { head: stale }]) {
    const f = forge({ pull });
    assert.equal(await f.run(), 1);
    assert.deepEqual([f.checkReads(), f.writes], [[], []]);
  }
});

void test("enqueue has no flag that skips the checks", async () => {
  for (const flag of ["--force", "--force-red", "--skip-checks"]) {
    const f = forge();
    await assert.rejects(f.run(flag), /Unknown option/u);
    assert.deepEqual([f.reads, f.writes], [[], []]);
  }
});

void test("check runs are read across pages and listed once", async () => {
  const many = [...others(100), ...green];
  const f = forge({ checks: many });
  assert.equal(await f.run(), 0);
  assert.equal(f.checkReads().length, 4);
  assert.ok(!f.lines.some((line) => line.startsWith("note:")));
  const moved = forge({
    answer: (page) => ({
      total_count: 200,
      check_runs: page === 1 ? others(100) : [...others(100).slice(99), ...green],
    }),
  });
  assert.equal((await moved.github.checkRunsRest(HEAD)).length, 103);
  assert.equal(moved.checkReads().length, 2);
  const exact = forge({ checks: others(100) });
  assert.equal((await exact.github.checkRunsRest(HEAD)).length, 100);
  assert.equal(exact.checkReads().length, 1);
  const endless = forge({ answer: () => ({ total_count: 1e6, check_runs: others(100) }) });
  await assert.rejects(endless.github.checkRunsRest(HEAD), /exceeded 50 pages/u);
});

void test("check run links are web links or nothing", async () => {
  const fallback = "https://ci.example/1";
  const f = forge({
    checks: [
      check(1, "a", { html_url: null, details_url: fallback }),
      check(2, "b", { html_url: undefined, head_sha: undefined }),
      check(3, "c", { html_url: "javascript:alert(1)" }),
      check(4, "d", { html_url: "https://x.example/a b" }),
    ],
  });
  const runs = await f.github.checkRunsRest(HEAD);
  assert.deepEqual(
    runs.map((run) => run.htmlUrl),
    [fallback, null, null, null],
  );
  assert.deepEqual(runs[0], {
    id: 1,
    name: "a",
    status: "completed",
    conclusion: "success",
    startedAt: null,
    completedAt: "2026-01-01T00:00:00Z",
    htmlUrl: fallback,
  });
});

void test("an empty web link falls back and control characters drop a link", async () => {
  const fallback = "https://ci.example/1";
  const dirty = ["https://x.example/\u001B[31mINJECTED\u001B[0m", "https://x.example/\u009B31m"];
  const f = forge({
    checks: [
      check(1, "a", { html_url: "", details_url: fallback }),
      check(2, "b", { html_url: "", details_url: "" }),
      ...dirty.map((html_url, index) => check(index + 3, "c", { html_url })),
      ...dirty.map((url, index) => check(index + 5, "d", { html_url: null, details_url: url })),
    ],
  });
  const runs = await f.github.checkRunsRest(HEAD);
  assert.deepEqual(
    runs.map((run) => run.htmlUrl),
    [fallback, null, null, null, null, null],
  );
});

void test("malformed check runs stop enqueue before any write", async () => {
  const fields: Json[] = [
    { id: 0 },
    { id: 1.5 },
    { id: "1" },
    { name: "" },
    { name: null },
    { status: "" },
    { conclusion: "" },
    { conclusion: undefined },
    { completed_at: "yesterday" },
    { completed_at: undefined },
    { html_url: 1 },
    { head_sha: "b".repeat(40) },
    { details_url: 1 },
  ];
  const answers: unknown[] = [
    [],
    {},
    { total_count: 1, check_runs: null },
    { total_count: "1", check_runs: [] },
    { total_count: -1, check_runs: [] },
    { total_count: 1.5, check_runs: [] },
    { total_count: -1, check_runs: others(100) },
    { total_count: 1, check_runs: [null] },
    ...fields.map((over) => ({ total_count: 1, check_runs: [check(1, "validate", over)] })),
  ];
  for (const answer of answers) {
    const f = forge({ answer: () => answer });
    await assert.rejects(f.run(), /malformed/u, JSON.stringify(answer));
    assert.deepEqual([f.writes, f.lines], [[], []]);
  }
  const f = forge();
  await assert.rejects(f.github.checkRunsRest("main"), /malformed/u);
  assert.deepEqual(f.reads, []);
});
