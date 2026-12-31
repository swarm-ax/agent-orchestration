import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runCli, type CliDeps } from "./cli.ts";
import { createGitHub } from "./github.ts";
import type { ProbeSlot, QueueWal } from "./state.ts";
import type { PullSnapshot } from "./types.ts";
import { merged, pull as queuedPull, restStubs, setup } from "./wait-fixture.ts";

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
}>;

function queue({ statuses = [], fail, pulls = [pull(5)], wal, env }: Setup = {}) {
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

void test("enqueue registers the thread's watch, keeps suggesting wait, and withdraw drops it", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".local/state/agent-orchestration/queue-watch");
  const path = join(dir, "watches/o__r__5.json");
  const untracked = queue({ env: { HOME: home } });
  assert.equal(await untracked.run(...enqueue), 0);
  assert.equal(existsSync(dir), false, "without a thread nothing is recorded");

  const env = { HOME: home, T3CODE_THREAD_ID: "thread-1" };
  const q = queue({ env, pulls: [pull(5, ["land"])] });
  assert.equal(await q.run(...enqueue), 0);
  const watch = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  assert.equal(watch["thread"], "thread-1");
  assert.equal(watch["head"], HEAD);
  assert.deepEqual(watch["labels"], ["land", "land-urgent"]);
  assert.match(q.lines.join("\n"), /^next: run in background: .* wait 5 /mu);
  assert.doesNotMatch(q.lines.join("\n"), /queue-watch/u, "an absent service is silent");

  writeFileSync(
    join(dir, "health.json"),
    JSON.stringify({ lastOkAt: "2000-01-01T00:00:00Z", stopped: false }),
  );
  const stale = queue({ env });
  assert.equal(await stale.run(...enqueue), 0);
  assert.match(stale.lines.join("\n"), /warning: queue-watch is unhealthy .*queue-watch status/u);
  assert.match(stale.lines.join("\n"), /^next: run in background: .* wait 5 /mu);

  const other = queue({ env: { HOME: home, T3CODE_THREAD_ID: "thread-2" } });
  assert.equal(await other.run("withdraw", "5"), 0);
  assert.ok(existsSync(path), "another thread's withdraw leaves the owner's watch");
  assert.equal(await q.run("withdraw", "5"), 0);
  assert.equal(existsSync(path), false);
});

void test("a state folder that cannot be written warns and never fails the enqueue", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, ".local"), "a file where the state folder should be");
  const q = queue({ env: { HOME: home, T3CODE_THREAD_ID: "thread-1" } });
  assert.equal(await q.run(...enqueue), 0);
  assert.match(q.lines.join("\n"), /warning: queue-watch did not record #5 /u);
});

void test("wait registers what nobody holds and notes when it returns", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".local/state/agent-orchestration/queue-watch");
  const landed = setup(() => queuedPull(5, merged));
  const wait = (thread: string, ...args: string[]) =>
    runCli(["wait", "5", ...args], {
      repo: "o/r",
      github: landed.github,
      env: { HOME: home, T3CODE_THREAD_ID: thread },
      out: () => {},
    });
  const watch = () => readFileSync(join(dir, "watches/o__r__5.json"), "utf8");
  assert.equal(await wait("thread-1"), 0);
  assert.match(watch(), /"head":"","thread":"thread-1".*cli\.ts wait 5"/u);
  assert.ok(existsSync(join(dir, `wait-exited/o__r__5__${HEAD}.json`)));
  assert.equal(await wait("thread-2"), 0);
  assert.match(watch(), /"thread":"thread-1"/u, "a second waiter does not take the watch over");
  assert.equal(await wait("thread-2", "--head", HEAD), 0);
  assert.match(watch(), /"thread":"thread-2"/u, "a new head is a new watch");
});
