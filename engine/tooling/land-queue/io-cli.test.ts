import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGitHubRepo, resolveToken, runCli } from "./cli.ts";
import { createGitHub, GitHubError } from "./github.ts";
import { restoreRetargets, retargetBeforePush, safeBranchesToDelete } from "./retarget.ts";
import type { ActiveWal, QueueWal } from "./state.ts";
import type { PullSnapshot } from "./types.ts";
import { passingCheckRuns } from "./wait-fixture.ts";

const TOKEN = "ghs_secret_token";
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };

function client(...replies: (Response | Error)[]) {
  const calls: Call[] = [];
  let clock = Date.now();
  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    baseDelayMs: 1,
    retryBudgetMs: 8,
    now: () => clock,
    sleep: (ms) => Promise.resolve((clock += ms)),
    transport: (url, init) => {
      const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      const headers = init.headers as Record<string, string>;
      calls.push({ method: init.method ?? "", url, headers, body });
      const reply = replies.length > 1 ? replies.shift() : replies[0];
      if (reply instanceof Error) return Promise.reject(reply);
      assert.ok(reply);
      return Promise.resolve(reply.clone());
    },
  });
  return { github, calls };
}

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers });

type FakeRun = Partial<Record<"created_at" | "head_sha" | "display_title" | "status", string>>;
const runs = (id: number, over: FakeRun = {}) => ({
  workflow_runs: [{ id, head_sha: HEAD, created_at: new Date().toISOString(), ...over }],
});

void test("reuses the cached body on 304 through If-None-Match", async () => {
  const { github, calls } = client(
    json(runs(7), 200, { etag: '"v1"' }),
    new Response(null, { status: 304 }),
  );
  const match = { headSha: HEAD, sinceMs: Date.now() - 60_000 };
  assert.equal(await github.findDispatchedRun("q.yml", "main", match), 7);
  assert.equal(await github.findDispatchedRun("q.yml", "main", match), 7);
  assert.equal(calls[0]?.headers["if-none-match"], undefined);
  assert.equal(calls[1]?.headers["if-none-match"], '"v1"');
});

void test("retries transient failures within the budget", async () => {
  const { github, calls } = client(
    new Error("getaddrinfo ENOTFOUND"),
    json({}, 502),
    json({}, 429),
    json({}),
  );
  await github.retarget(1, "main");
  assert.equal(calls.length, 4);
  const down = client(json({}, 503));
  await assert.rejects(down.github.retarget(1, "main"), /failed \(503\)/u);
  assert.equal(down.calls.length, 4);
  const denied = client(json({}, 422));
  await assert.rejects(denied.github.retarget(1, "main"), GitHubError);
  assert.equal(denied.calls.length, 1);
});

void test("never leaks the token in errors", async () => {
  for (const reply of [new Error(`bad header Bearer ${TOKEN}`), json({ message: TOKEN }, 401)]) {
    const error = await client(reply)
      .github.retarget(1, "main")
      .then(() => assert.fail(), String);
    assert.ok(!error.includes(TOKEN), error);
    assert.match(error, /\*\*\*/u);
  }
});

void test("looks a run up before dispatching and never blindly re-dispatches", async () => {
  const match = { headSha: HEAD };
  const found = client(json(runs(9)));
  assert.equal(await found.github.dispatchWorkflow("q.yml", "land/1", match, {}), 9);
  assert.deepEqual(
    found.calls.map((call) => call.method),
    ["GET"],
  );
  const lost = client(json({ workflow_runs: [] }), new Error("socket hang up"));
  await assert.rejects(lost.github.dispatchWorkflow("q.yml", "land/1", match, {}));
  assert.deepEqual(
    lost.calls.map((call) => call.method),
    ["GET", "POST"],
  );
});

void test("holds a second dispatch while a lost POST may still be indexing", async () => {
  const t0 = Date.now();
  let clock = t0;
  let indexed: unknown[] = [];
  let posts = 0;
  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    now: () => clock,
    transport: (_url, init) => {
      if (init.method !== "POST") return Promise.resolve(json({ workflow_runs: indexed }));
      posts += 1;
      return Promise.reject(new Error("socket hang up"));
    },
  });
  const dispatch = (dispatchedAtMs?: number) =>
    github.dispatchWorkflow(
      "q.yml",
      "main",
      { headSha: HEAD, ...(dispatchedAtMs === undefined ? {} : { dispatchedAtMs }) },
      {},
    );
  await assert.rejects(dispatch(), GitHubError);
  clock = t0 + 10_000;
  assert.equal(await dispatch(t0), undefined);
  assert.equal(posts, 1);
  clock = t0 + 20_000;
  indexed = runs(11, { created_at: new Date(t0 + 1_000).toISOString() }).workflow_runs;
  assert.equal(await dispatch(t0), 11);
  assert.equal(posts, 1);
  indexed = [];
  clock = t0 + 299_999;
  assert.equal(await dispatch(t0), undefined);
  assert.equal(posts, 1);
  clock = t0 + 301_000;
  await assert.rejects(dispatch(t0), GitHubError);
  assert.equal(posts, 2);
});

void test("correlates batches sharing one main sha and dispatches each only once", async () => {
  const main = runs(42, { display_title: "ao-land-queue batch-42" });
  const { github, calls } = client(
    json({ workflow_runs: [] }),
    new Response(null, { status: 204 }),
    json(main),
  );
  const dispatch = (batchId: string) =>
    github.dispatchWorkflow("q.yml", "main", { batchId, headSha: OLD }, {});
  assert.equal(await dispatch("batch-42"), undefined);
  assert.equal(await dispatch("batch-42"), 42);
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
  assert.equal(await dispatch("batch-43"), undefined);
  assert.equal(await dispatch("batch-4"), undefined);
  assert.equal(calls.filter((call) => call.method === "POST").length, 3);
  const named = client(json({ workflow_runs: [{ ...main.workflow_runs[0], name: "batch-7" }] }));
  assert.equal(await named.github.findDispatchedRun("q", "main", { headSha: OLD }), undefined);
});

void test("rejects runs older than the window even while they are still active", async () => {
  const created_at = new Date(Date.now() - 20 * 60_000).toISOString();
  const stale = runs(3, { created_at, status: "in_progress" });
  const { github, calls } = client(json(stale));
  assert.equal(await github.findDispatchedRun("a b.yml", "main", { headSha: HEAD }), undefined);
  const url = calls[0]?.url ?? "";
  assert.match(url, /workflows\/a%20b\.yml\/runs\?event=workflow_dispatch&branch=main&/u);
  assert.match(url, /&created=%3E%3D\d{4}-\d{2}-\d{2}T.*&per_page=100&page=1$/u);
  const match = { headSha: HEAD, sinceMs: Date.now() - 30 * 60_000 };
  assert.equal(await client(json(stale)).github.findDispatchedRun("q", "main", match), 3);
});

void test("pages through full run listings and fails closed past the cap", async () => {
  const other = runs(1, { head_sha: OLD }).workflow_runs[0];
  const full = json({ workflow_runs: Array.from({ length: 100 }, () => other) });
  const second = client(full, json(runs(2)));
  assert.equal(await second.github.findDispatchedRun("q", "main", { headSha: HEAD }), 2);
  assert.match(second.calls[1]?.url ?? "", /&page=2$/u);
  const endless = client(full);
  await assert.rejects(
    endless.github.findDispatchedRun("q", "main", { headSha: HEAD }),
    /exceeded 5 pages/u,
  );
  assert.equal(endless.calls.length, 5);
});

void test("keeps the retry budget on the wall clock", async () => {
  let clock = 0;
  const slept: number[] = [];
  let attempts = 0;
  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    now: () => clock,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve((clock += ms));
    },
    transport: () => {
      attempts++;
      clock += 30_000;
      return Promise.resolve(json({}, 502));
    },
  });
  await assert.rejects(github.retarget(1, "main"), /failed \(502\)/u);
  assert.ok(slept.length > 0);
  assert.ok(clock <= 240_000, `spent ${clock} ms`);
  assert.equal(attempts, 6);
});

function limited(status: number, headers: Record<string, string>, body = {}) {
  const slept: number[] = [];
  let clock = 1_000_000;
  let attempts = 0;
  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    now: () => clock,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve((clock += ms));
    },
    transport: () =>
      Promise.resolve(attempts++ === 0 ? json(body, status, headers) : json({}, 200)),
  });
  return { run: () => github.retarget(1, "main"), slept, attempts: () => attempts };
}

void test("waits as long as the rate limit asks, or fails at once past the budget", async () => {
  const soon = limited(429, { "retry-after": "120" });
  await soon.run();
  assert.deepEqual(soon.slept, [120_000]);
  const late = limited(429, { "retry-after": "600" });
  await assert.rejects(late.run(), /failed \(429\)/u);
  assert.deepEqual([late.slept, late.attempts()], [[], 1]);
  const dated = limited(503, { "retry-after": new Date(1_090_000).toUTCString() });
  await dated.run();
  assert.deepEqual(dated.slept, [90_000]);
  const garbled = limited(429, { "retry-after": "soon" });
  await garbled.run();
  assert.deepEqual(garbled.slept, [1000]);
  const reset = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1060" };
  const primary = limited(403, reset);
  await primary.run();
  assert.deepEqual(primary.slept, [60_000]);
  const secondary = limited(403, {}, { message: "You have exceeded a secondary rate limit" });
  await secondary.run();
  assert.deepEqual(secondary.slept, [60_000]);
  const denied = limited(403, { "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "1060" });
  await assert.rejects(denied.run(), /failed \(403\)/u);
  assert.deepEqual([denied.slept, denied.attempts()], [[], 1]);
});

void test("redacts the token from GraphQL errors sent with HTTP 200", async () => {
  const errors = [{ message: `bad ${TOKEN} and ghp_otherSecret123` }];
  const error = await client(json({ errors }))
    .github.openPulls()
    .then(() => assert.fail(), String);
  assert.ok(!error.includes(TOKEN) && !error.includes("otherSecret123"), error);
  assert.match(error, /GraphQL.*\*\*\*/u);
});

void test("reruns once without retry and cancels finished runs quietly", async () => {
  const rerun = client(json({}, 502));
  await assert.rejects(rerun.github.rerunFailedJobs(8), /failed \(502\)/u);
  assert.equal(rerun.calls.length, 1);
  assert.match(rerun.calls[0]?.url ?? "", /actions\/runs\/8\/rerun-failed-jobs$/u);
  const done = client(json({}, 409));
  await done.github.cancelRun(8);
  assert.match(done.calls[0]?.url ?? "", /actions\/runs\/8\/cancel$/u);
  await assert.rejects(client(json({}, 403)).github.cancelRun(8), GitHubError);
});

void test("posts a failure comment once per dedupe key and tolerates absent targets", async () => {
  const seen = client(json([{ body: "<!-- ao-land-failure: k -->" }]));
  assert.equal(await seen.github.commentFailure(1, "k", "boom"), false);
  assert.equal(seen.calls.length, 1);
  const fresh = client(json([]), json({}));
  assert.equal(await fresh.github.commentFailure(1, "k", "boom"), true);
  assert.deepEqual(fresh.calls[1]?.body, { body: "<!-- ao-land-failure: k -->\nboom" });
  const gone = (status: number) => client(json({ message: "Reference does not exist" }, status));
  await gone(404).github.removeLabel(1, "land");
  const branch = gone(422);
  await branch.github.deleteBranch("land/a#b");
  assert.match(branch.calls[0]?.url ?? "", /refs\/heads\/land\/a%23b$/u);
  await client(json({}, 404)).github.removeLabel(1, "land");
  await client(json({}, 404)).github.deleteBranch("land/1");
  await assert.rejects(client(json({}, 422)).github.deleteBranch("land/1"));
  await assert.rejects(client(json({}, 403)).github.removeLabel(1, "land"));
});

function node(over: Record<string, unknown> = {}) {
  return {
    number: 5,
    title: "PR 5",
    body: "text",
    state: "OPEN",
    isDraft: false,
    isFork: false,
    headSha: HEAD,
    headRef: "branch-5",
    baseRef: "main",
    labels: [] as string[],
    threads: [] as boolean[],
    ...over,
  };
}

function graph({ labels, threads, ...rest }: ReturnType<typeof node>) {
  return {
    ...rest,
    labels: { nodes: labels.map((name) => ({ name })) },
    reviewThreads: {
      pageInfo: { hasNextPage: false },
      nodes: threads.map((isResolved) => ({ isResolved })),
    },
    timelineItems: {
      nodes: labels.map((name) => ({ createdAt: "2026-01-01T00:00:00Z", label: { name } })),
    },
  };
}

function cli(
  pull: ReturnType<typeof node>,
  wal?: QueueWal | null,
  others: ReturnType<typeof node>[] = [],
) {
  const [log, lines]: [string[], string[]] = [[], []];
  const record = (entry: string) => Promise.resolve(log.push(entry));
  const github = {
    pullStatusRest: () => assert.fail("unexpected status read"),
    failureCommentsRest: () => assert.fail("unexpected failure comment read"),
    pullRest: () => Promise.resolve(snapshot(pull)),
    openPullsRest: () => Promise.resolve([...others, pull].map(snapshot)),
    unresolvedThreadCount: () => Promise.resolve(pull.threads.filter((done) => !done).length),
    queuedAtRest: () => Promise.resolve(1),
    setBody: (_: number, body: string) => record(`body ${body}`),
    addLabel: (_: number, label: string) => record(`add ${label}`),
    removeLabel: (_: number, label: string) => record(`remove ${label}`),
    wakeWorkflow: () => Promise.resolve("waiting" as const),
    checkRunsRest: passingCheckRuns,
  };
  const readState = wal === undefined ? undefined : () => wal;
  const deps = { github, repo: "o/r", readState, out: (line: string) => void lines.push(line) };
  return { run: (...argv: string[]) => runCli(argv, deps), log, lines };
}

const snapshot = ({ threads, ...pull }: ReturnType<typeof node>): PullSnapshot => ({
  ...(pull as Omit<PullSnapshot, "unresolvedThreadCount" | "requeueCount" | "queuedAt">),
  unresolvedThreadCount: threads.filter((resolved) => !resolved).length,
  requeueCount: 0,
  queuedAt: 1,
});

const wal = (over: Partial<ActiveWal> = {}): ActiveWal => ({
  version: 1,
  batchId: "b1",
  baseSha: OLD,
  candidateSha: HEAD,
  tempBranch: "land/b1",
  pulls: [],
  attempt: 1,
  infraRetries: 0,
  requeueCounts: {},
  updatedAt: 1,
  ...over,
});

void test("reads GraphQL snapshots including unresolved threads", async () => {
  const raw = graph(node({ labels: ["land"], threads: [true, false] }));
  const { github } = client(json({ data: { repository: { pullRequest: raw } } }));
  const pull = await github.pull(5);
  assert.equal(pull.unresolvedThreadCount, 1);
  assert.deepEqual(pull.labels, ["land"]);
  assert.equal(pull.queuedAt, Date.parse("2026-01-01T00:00:00Z"));
  const pageInfo = { hasNextPage: false, endCursor: "c" };
  const page = { data: { repository: { pullRequests: { nodes: [raw], pageInfo } } } };
  assert.equal((await client(json(page)).github.openPulls()).length, 1);
  await assert.rejects(client(json({ errors: ["rate"] })).github.openPulls(), /GraphQL/u);
});

void test("matches queue labels case-insensitively for the queue time", async () => {
  const raw = graph(node({ labels: ["LAND"] }));
  const { github } = client(json({ data: { repository: { pullRequest: raw } } }));
  assert.equal((await github.pull(5)).queuedAt, Date.parse("2026-01-01T00:00:00Z"));
});

void test("keeps requeue caps and shows no batch with an idle WAL", async () => {
  const requeueCounts = { [`5:${HEAD}`]: 3 };
  const none = { batchId: null, baseSha: null, candidateSha: null, tempBranch: null };
  const idle: QueueWal = { version: 1, ...none, pulls: [], requeueCounts, updatedAt: 1 };
  const capped = cli(node({ labels: ["land"], body: `<!-- ao-land-head: ${HEAD} -->` }), idle);
  assert.equal(await capped.run("enqueue", "5", "--head", HEAD), 1);
  await capped.run("status");
  await capped.run("status", "--json");
  assert.deepEqual(capped.lines.slice(0, 4), [
    "rejected: #5 max-requeues",
    "active: none",
    "queued: 1",
    "#5 normal base=main max-requeues",
  ]);
  assert.equal((JSON.parse(capped.lines[4] ?? "") as { active: unknown }).active, null);
});

void test("falls back to the gh token only when the environment has none", () => {
  const none = () => assert.fail("fallback must not run");
  assert.equal(resolveToken({ GH_TOKEN: "a", GITHUB_TOKEN: "b" }, none), "a");
  assert.equal(resolveToken({ GH_TOKEN: "", GITHUB_TOKEN: "b" }, none), "b");
  assert.equal(
    resolveToken({ GH_TOKEN: "" }, () => "c\n"),
    "c",
  );
  assert.throws(() => resolveToken({}, () => ""), /set GH_TOKEN or GITHUB_TOKEN/u);
});

void test("enqueue writes the head marker then the label", async () => {
  const plain = cli(node());
  assert.equal(await plain.run("enqueue", "5", "--head", HEAD), 0);
  assert.deepEqual(plain.log, [`body text\n\n<!-- ao-land-head: ${HEAD} -->`, "add land"]);
  assert.deepEqual(plain.lines, [
    `enqueued: #5 head=${HEAD} label=land`,
    `next: run in background: node engine/tooling/land-queue/cli.ts wait 5 --head ${HEAD} (stop watching #5 in other PR-watch tools)`,
  ]);
  const urgent = cli(node({ body: `x\n\n<!-- ao-land-head: ${OLD} -->`, labels: ["land"] }));
  assert.equal(await urgent.run("enqueue", "5", "--head", HEAD, "--urgent"), 0);
  assert.deepEqual(urgent.log, [
    `body x\n\n<!-- ao-land-head: ${HEAD} -->`,
    "remove land",
    "add land-urgent",
  ]);
});

void test("enqueue rejects inadmissible pulls without mutating them", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ state: "CLOSED" }, "not-open"],
    [{ isDraft: true }, "draft"],
    [{ isFork: true }, "fork"],
    [{ labels: ["Hold"] }, "hold-label"],
    [{ threads: [false] }, "unresolved-threads"],
    [{ headSha: OLD }, "land-head-mismatch"],
    [{ body: "<!-- ao-land-head: broken" }, "invalid-land-head"],
  ];
  for (const [over, reason] of cases) {
    const rejected = cli(node(over));
    assert.equal(await rejected.run("enqueue", "5", "--head", HEAD), 1);
    assert.deepEqual(rejected.lines, [`rejected: #5 ${reason}`]);
    assert.deepEqual(rejected.log, []);
  }
  const spent = cli(node(), wal({ requeueCounts: { [`5:${HEAD}`]: 3 } }));
  assert.equal(await spent.run("enqueue", "5", "--head", HEAD), 1);
  assert.deepEqual(spent.lines, ["rejected: #5 max-requeues"]);
});

void test("enqueue checks the real base of a pull", async () => {
  const release = cli(node({ baseRef: "release" }), undefined, [node({ number: 4 })]);
  assert.equal(await release.run("enqueue", "5", "--head", HEAD), 1);
  assert.deepEqual(release.lines, ["rejected: #5 unknown-base-branch"]);
  assert.deepEqual(release.log, []);
  const parent = node({ number: 4, headRef: "branch-4" });
  const stacked = cli(node({ baseRef: "branch-4" }), undefined, [parent]);
  assert.equal(await stacked.run("enqueue", "5", "--head", HEAD), 0);
  assert.deepEqual(stacked.log, [`body text\n\n<!-- ao-land-head: ${HEAD} -->`, "add land"]);
});

void test("accepts only github.com origins", () => {
  for (const url of [
    "https://github.com/o/r.git",
    "https://github.com/o/r",
    "https://x-access-token:t@github.com/o/r.git",
    "https://user@github.com/o/r.git",
    "git@github.com:o/r.git",
    "ssh://git@github.com/o/r.git",
  ])
    assert.equal(parseGitHubRepo(url), "o/r", url);
  for (const url of [
    "https://mirror-github.com/o/r.git",
    "git@evilgithub.com:o/r.git",
    "https://github.com.evil.test/o/r.git",
    "https://evil.test/@github.com/o/r.git",
    "/srv/github.com/o/r.git",
    "origin",
    "",
    "https://mirror.example?tag@github.com/org/repo.git",
    "https://mirror.example#tag@github.com/org/repo.git",
    "https://github.com/o/r.git?x=1",
    "https://github.com/o/r.git#frag",
    "https://github.com/o/r?",
    "https://github.com/o/r#",
    "https://github.com/o/r/extra",
  ])
    assert.equal(parseGitHubRepo(url), "", url);
});

void test("rejects malformed arguments", async () => {
  const { run, log } = cli(node());
  for (const argv of [
    ["enqueue", "05", "--head", HEAD],
    ["enqueue", "5", "--head", HEAD.toUpperCase()],
    ["enqueue", "5"],
    ["enqueue", "5", "extra", "--head", HEAD],
    ["withdraw", "5", "--urgent"],
    ["status", "5"],
    ["status", "--force"],
    [],
  ])
    await assert.rejects(run(...argv));
  assert.deepEqual(log, []);
});

void test("withdraw removes only the present queue labels", async () => {
  const present = cli(node({ labels: ["land", "land-urgent", "bug"] }));
  assert.equal(await present.run("withdraw", "5"), 0);
  assert.deepEqual(present.log, ["remove land", "remove land-urgent"]);
  const absent = cli(node());
  assert.equal(await absent.run("withdraw", "5"), 0);
  assert.deepEqual([absent.log, absent.lines], [[], ["withdrawn: #5"]]);
});

void test("status prints the active batch and queue as text and JSON", async () => {
  const pulls = [{ number: 4, headSha: HEAD, originalBase: "main", retargeted: false }];
  const queued = node({ labels: ["land-urgent"], body: `<!-- ao-land-head: ${HEAD} -->` });
  const text = cli(queued, wal({ pulls, validationRunId: 12 }));
  assert.equal(await text.run("status"), 0);
  assert.deepEqual(text.lines, [
    `active: b1 base=${OLD} candidate=${HEAD} run=12 pulls=#4`,
    "queued: 1",
    "#5 urgent base=main ready",
  ]);
  const machine = cli(queued, null);
  assert.equal(await machine.run("status", "--json"), 0);
  assert.deepEqual(JSON.parse(machine.lines[0] ?? ""), {
    active: null,
    queued: [{ number: 5, head: HEAD, base: "main", priority: "urgent", state: "ready" }],
  });
  const unknown = cli(queued);
  await unknown.run("status");
  assert.equal(unknown.lines[0], "active: unknown");
});

function stack(reject: Record<number, number> = {}) {
  const events: string[] = [];
  const open = (number: number, baseRef: string) =>
    snapshot(node({ number, baseRef, headRef: `branch-${number}` }));
  const openPulls = [
    open(1, "main"),
    open(2, "branch-1"),
    open(3, "branch-2"),
    open(9, "branch-1"),
  ];
  const layer = (number: number, originalBase: string) => ({
    number,
    headSha: HEAD,
    originalBase,
    retargeted: false,
  });
  const bases = new Map(openPulls.map((pull) => [pull.number, pull.baseRef]));
  const writes: ActiveWal[] = [];
  const github = {
    pull: (number: number) =>
      Promise.resolve(snapshot(node({ number, baseRef: bases.get(number) }))),
    retarget: (number: number, base: string) => {
      events.push(`patch ${number} ${base}`);
      const status = reject[number];
      if (status !== undefined && base === "main")
        return Promise.reject(new GitHubError(status, "rejected"));
      bases.set(number, base);
      return Promise.resolve(null);
    },
  };
  const run = () =>
    retargetBeforePush({
      github,
      repo: ".",
      remote: "origin",
      defaultBranch: "main",
      refSha: null,
      openPulls,
      wal: wal({ pulls: [layer(1, "main"), layer(2, "branch-1"), layer(3, "branch-2")] }),
      writeWal: (_repo, _remote, state) => {
        const flagged = state.pulls.filter((pull) => pull.retargeted).map((pull) => pull.number);
        events.push(`wal ${flagged.join()}`);
        writes.push(structuredClone(state));
        return OLD;
      },
    });
  return { run, events, openPulls, github, bases, writes };
}

void test("records retargets in the WAL before the first PATCH and reads nothing after", async () => {
  const { run, events } = stack();
  assert.equal((await run()).ok, true);
  assert.deepEqual(events, ["wal 2,3,9", "patch 2 main", "patch 3 main", "patch 9 main"]);
});

void test("rolls back and cascades only from the rejected layer", async () => {
  const { run, events } = stack({ 3: 422 });
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(result.failedPr, 3);
  assert.deepEqual(result.cascaded, []);
  assert.deepEqual(events, [
    "wal 2,3,9",
    "patch 2 main",
    "patch 3 main",
    "patch 2 branch-1",
    "wal ",
  ]);
  const lower = await stack({ 2: 422 }).run();
  assert.equal(lower.ok, false);
  assert.deepEqual(lower.cascaded, [{ number: 3, ancestor: 2 }]);
});

void test("restores every attempted retarget on an ambiguous failure", async () => {
  const { run, events } = stack({ 3: 502 });
  await assert.rejects(run(), GitHubError);
  assert.deepEqual(events.slice(3), ["patch 2 branch-1"]);
});

void test("keeps branches that open children still target", async () => {
  const { run, openPulls } = stack({ 9: 422 });
  assert.equal((await run()).ok, true);
  const external = openPulls.filter((pull) => pull.number === 9);
  assert.deepEqual(safeBranchesToDelete(openPulls.slice(0, 3), external), ["branch-2", "branch-3"]);
});

void test("restores only open pulls still on the default branch", async () => {
  const { github, events, bases } = stack();
  const flagged = (number: number, retargeted: boolean) => ({
    number,
    headSha: HEAD,
    originalBase: `branch-${number}`,
    retargeted,
  });
  bases.set(1, "main").set(2, "release").set(3, "main");
  await restoreRetargets(github, [flagged(1, false), flagged(2, true)], "main");
  assert.deepEqual(events, []);
  await restoreRetargets(github, [flagged(3, true)], "main");
  assert.deepEqual(events, ["patch 3 branch-3"]);
  const closed = { ...github, pull: () => Promise.resolve(snapshot(node({ state: "CLOSED" }))) };
  await restoreRetargets(closed, [flagged(3, true)], "main");
  assert.equal(events.length, 1);
  const down = { ...github, pull: () => Promise.reject(new Error("no")) };
  await assert.rejects(restoreRetargets(down, [flagged(3, true)], "main"), AggregateError);
});

void test("records a rejected external child as never retargeted", async () => {
  const { run, writes } = stack({ 9: 422 });
  const result = await run();
  assert.equal(result.ok, true);
  const flags = writes.at(-1)?.pulls.map((pull) => [pull.number, pull.retargeted]);
  assert.deepEqual(flags, [
    [1, false],
    [2, true],
    [3, true],
    [9, false],
  ]);
});
