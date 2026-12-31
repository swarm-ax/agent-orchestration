import assert from "node:assert/strict";
import { test } from "node:test";

import { runCli, type CliDeps } from "./cli.ts";
import { createGitHub } from "./github.ts";
import type { ProbeSlot, QueueWal } from "./state.ts";
import type { PullSnapshot } from "./types.ts";
import { restStubs } from "./wait-fixture.ts";
import { holdState, watchHome } from "./watch-fixture.ts";

const TOKEN = "ghs_secret_token";
const HEAD = "a".repeat(40);
const RETRY = "gh workflow run land-queue.yml --repo o/r --ref main";
const POSTED = "POST /repos/o/r/actions/workflows/land-queue.yml/dispatches";

const pull = (
  number: number,
  labels: string[] = [],
  over: Partial<PullSnapshot> = {},
): PullSnapshot => ({
  number,
  title: "t",
  body: "",
  state: "OPEN",
  isDraft: false,
  isFork: false,
  headSha: HEAD,
  headRef: `branch-${number}`,
  baseRef: "main",
  labels,
  unresolvedThreadCount: 0,
  requeueCount: 0,
  queuedAt: 1,
  ...over,
});

type Setup = Partial<{
  statuses: string[];
  fail: "GET" | "POST";
  pulls: PullSnapshot[];
  wal: QueueWal | null | undefined;
  env: NodeJS.ProcessEnv;
  onWake: () => void;
}>;

function queue({ statuses = [], fail, pulls = [pull(5)], wal, env, onWake }: Setup = {}) {
  const requests: string[] = [];
  const lines: string[] = [];
  const bodies: unknown[] = [];
  const runs = statuses.map((status) => ({ status }));
  const actions = createGitHub({
    repo: "o/r",
    token: TOKEN,
    retryBudgetMs: 0,
    transport: (url, init) => {
      const { pathname, search } = new URL(url);
      requests.push(`${init.method} ${pathname}${search}`);
      if (init.method === fail)
        return Promise.resolve(new Response(`denied ${TOKEN}`, { status: 403 }));
      if (init.method === "GET")
        return Promise.resolve(new Response(JSON.stringify({ workflow_runs: runs })));
      bodies.push(JSON.parse(init.body as string));
      runs.push({ status: "queued" });
      onWake?.();
      return Promise.resolve(new Response(null, { status: 204 }));
    },
  });
  let listed = 0;
  const done = () => Promise.resolve(null);
  const github: CliDeps["github"] = {
    pullStatusRest: () => assert.fail("unexpected status read"),
    failureCommentsRest: () => assert.fail("unexpected failure comment read"),
    postStatus: () => Promise.resolve(null),
    pullRest: (n) =>
      Promise.resolve({ ...(pulls.find((p) => p.number === n) ?? pull(n)), baseSha: HEAD }),
    unresolvedThreadCount: () => Promise.resolve(0),
    queuedAtRest: () => Promise.resolve(1),
    openPullsRest: () => {
      listed += 1;
      return Promise.resolve(pulls);
    },
    setBody: done,
    addLabel: done,
    removeLabel: done,
    wakeWorkflow: actions.wakeWorkflow,
    ...restStubs,
  };
  const readState = wal === undefined ? undefined : () => wal;
  const deps = {
    runCheck: () => "b".repeat(40),
    github,
    repo: "o/r",
    readState,
    env,
    out: (line: string) => void lines.push(line),
  };
  return {
    run: (...argv: string[]) => runCli(argv, deps),
    requests,
    lines,
    bodies,
    posts: () => requests.filter((request) => request === POSTED).length,
    listed: () => listed,
  };
}

const enqueue = ["enqueue", "5", "--head", HEAD];

void test("enqueue, normal or urgent, wakes an idle queue or queues behind a running one", async () => {
  for (const argv of [enqueue, [...enqueue, "--urgent"]])
    for (const statuses of [[], ["completed"], ["in_progress", "completed"]]) {
      const q = queue({ statuses });
      assert.equal(await q.run(...argv), 0);
      assert.deepEqual(q.requests, [
        "GET /repos/o/r/actions/workflows/land-queue.yml/runs?branch=main&per_page=20",
        POSTED,
      ]);
      assert.deepEqual(q.bodies, [{ ref: "main" }]);
      assert.match(q.lines[0] ?? "", /^enqueued: #5 head=a{40} label=land(-urgent)?$/u);
      assert.equal(q.lines[1], "dispatched: land-queue.yml ref=main");
      assert.equal(
        q.lines[2],
        `next: run in background: node engine/tooling/land-queue/cli.ts wait 5 --head ${HEAD} (stop watching #5 in other PR-watch tools)`,
      );
    }
});

void test("enqueue leaves an unstarted run to read the label", async () => {
  for (const waiting of ["queued", "pending", "waiting", "requested"])
    for (const argv of [enqueue, [...enqueue, "--urgent"]]) {
      const q = queue({ statuses: ["in_progress", waiting] });
      assert.equal(await q.run(...argv), 0);
      assert.equal(q.posts(), 0, waiting);
      assert.deepEqual(q.lines, [
        `enqueued: #5 head=${HEAD} label=${argv.includes("--urgent") ? "land-urgent" : "land"}`,
        `next: run in background: node engine/tooling/land-queue/cli.ts wait 5 --head ${HEAD} (stop watching #5 in other PR-watch tools)`,
      ]);
    }
});

void test("a burst of enqueues dispatches one run", async () => {
  const q = queue({ statuses: ["in_progress"], pulls: [pull(5), pull(6)] });
  for (const number of ["5", "6", "5"])
    assert.equal(await q.run("enqueue", number, "--head", HEAD), 0);
  assert.equal(q.posts(), 1);
});

void test("a rejected enqueue never touches the workflow", async () => {
  const q = queue({ pulls: [pull(5, [], { isDraft: true })] });
  assert.equal(await q.run(...enqueue), 1);
  assert.deepEqual(q.requests, []);
});

void test("a failed wake names the retry command and hides the token", async () => {
  for (const fail of ["GET", "POST"] as const) {
    const q = queue({ fail });
    assert.equal(await q.run(...enqueue), 1, fail);
    assert.match(q.lines[0] ?? "", /^enqueued: #5 /u);
    const error = q.lines[1] ?? "";
    assert.equal(q.lines.length, 2);
    assert.ok(error.includes(RETRY) && error.includes(`GitHub ${fail} `), error);
    assert.ok(error.includes("(403)") && !error.includes(TOKEN), error);
    assert.equal(q.posts(), fail === "POST" ? 1 : 0);
  }
});

const idle: QueueWal = {
  version: 1,
  batchId: null,
  baseSha: null,
  candidateSha: null,
  tempBranch: null,
  pulls: [],
  requeueCounts: {},
  updatedAt: 1,
};
const busy: QueueWal = {
  version: 1,
  batchId: "b1",
  baseSha: HEAD,
  candidateSha: HEAD,
  tempBranch: "land/b1",
  pulls: [],
  requeueCounts: {},
  updatedAt: 1,
  attempt: 1,
  infraRetries: 0,
};

void test("withdraw wakes an idle queue only for the pulls left in it", async () => {
  for (const wal of [undefined, null, idle])
    for (const label of ["land", "land-urgent"]) {
      const q = queue({ pulls: [pull(5, ["land"]), pull(6, [label])], ...({ wal } as Setup) });
      assert.equal(await q.run("withdraw", "5"), 0);
      assert.equal(q.posts(), 1);
      assert.equal(q.lines[0], "withdrawn: #5");
    }
  const empty = queue({ pulls: [pull(5, ["land"]), pull(6, ["bug"])] });
  assert.equal(await empty.run("withdraw", "5"), 0);
  assert.deepEqual(empty.requests, []);
  const active = queue({ pulls: [pull(5, ["land"]), pull(6, ["land"])], wal: busy });
  assert.equal(await active.run("withdraw", "5"), 0);
  assert.deepEqual([active.requests, active.listed()], [[], 0]);
});

const slot = (lane: 0 | 1, number: number): ProbeSlot => ({
  lane,
  batchId: `n9-1-${lane === 0 ? "L" : "R"}`,
  baseSha: HEAD,
  candidateSha: "b".repeat(40),
  tempBranch: `land/batch-${lane}`,
  attempt: 1,
  infraRetries: 0,
  validationRunId: 20 + lane,
  pulls: [{ number, headSha: HEAD, originalBase: "main", retargeted: false }],
});

void test("withdraw and status see every active probe of a version 2 WAL", async () => {
  const pulls = [pull(5, ["land"]), pull(6, ["land"])];
  const line = (name: string, lane: number, number: number) =>
    `active: n9-1-${name} lane=${lane} base=${HEAD} candidate=${"b".repeat(40)} run=${20 + lane} pulls=#${number}`;
  const [left, right] = [line("L", 0, 5), line("R", 1, 6)];
  for (const [probes, expected] of [
    [
      [slot(0, 5), slot(1, 6)],
      [left, right],
    ],
    [[slot(1, 6)], [right]],
  ] as const) {
    const wal: QueueWal = { version: 2, probes: [...probes], requeueCounts: {}, updatedAt: 1 };
    const active = queue({ pulls, wal });
    assert.equal(await active.run("withdraw", "5"), 0);
    assert.deepEqual([active.requests, active.listed()], [[], 0]);
    const text = queue({ pulls, wal });
    await text.run("status");
    assert.deepEqual(text.lines.slice(0, -2), [...expected, "queued: 2"]);
    const json = queue({ pulls, wal });
    await json.run("status", "--json");
    assert.deepEqual((JSON.parse(json.lines[0] ?? "") as { active: unknown }).active, wal);
  }
});

void test("withdraw names the retry command when the wake fails", async () => {
  for (const fail of ["GET", "POST"] as const) {
    const q = queue({ fail, pulls: [pull(5, ["land"]), pull(6, ["land"])] });
    assert.equal(await q.run("withdraw", "5"), 1);
    assert.equal(q.lines[0], "withdrawn: #5");
    const error = q.lines[1] ?? "";
    assert.ok(error.includes(RETRY) && !error.includes(TOKEN), error);
  }
});

void test("enqueue registers the watch, still suggests wait, and withdraw drops it", async (t) => {
  const { home, names } = watchHome(t);
  const env = { HOME: home, T3CODE_THREAD_ID: "thread-1" };
  const q = queue({ env, pulls: [pull(5, ["land"])] });
  assert.equal(await q.run(...enqueue), 0);
  assert.deepEqual(names("watches"), ["o__r__5.json"]);
  assert.match(q.lines.join("\n"), /^next: run in background: .* wait 5 /mu);
  assert.equal(await q.run("withdraw", "5"), 0);
  assert.deepEqual(names("watches"), []);
});

void test("a busy state does not delay the wake; the watch changes after it", async (t) => {
  const { home, dir, names } = watchHome(t);
  const env = { HOME: home, T3CODE_THREAD_ID: "thread-1" };
  const warnings: string[] = [];
  t.mock.method(console, "error", (line: string) => void warnings.push(line));
  let release = holdState(dir);
  const q = queue({ env, pulls: [pull(5, ["land"])], onWake: () => release() });
  assert.equal(await q.run(...enqueue), 0);
  assert.deepEqual([names("watches"), warnings], [["o__r__5.json"], []]);
  release = holdState(dir);
  // Another queued pull request, so that withdraw wakes the queue.
  const pulls = [pull(5, ["land"]), pull(6, ["land"])];
  const w = queue({ env, pulls, onWake: () => release() });
  assert.equal(await w.run("withdraw", "5"), 0);
  assert.deepEqual([names("watches"), warnings], [[], []]);
  release = holdState(dir);
  assert.equal(await queue({ env, pulls: [pull(5, ["land"])] }).run("withdraw", "5"), 0);
  assert.match(warnings.pop() ?? "", /busy.*; action: run orch queue-watch remove 5 --repo o\/r$/u);
  assert.equal(await queue({ env, pulls: [pull(5, ["land"])] }).run(...enqueue), 0);
  release();
  assert.match(
    warnings.join("\n"),
    /did not record #5 .*busy.*; action: keep cli\.ts wait running/u,
  );
});
