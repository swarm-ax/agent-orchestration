import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { addWatch, endWatch, markDelivered, readRecords, tryLock } from "../../src/queue-watch/store.ts";
import { watchHome } from "./watch-fixture.ts";
import { runCli, type CliDeps } from "./cli.ts";
import { createGitHub } from "./github.ts";
import type { ProbeSlot, QueueWal } from "./state.ts";
import type { PullSnapshot } from "./types.ts";
import { restStubs } from "./wait-fixture.ts";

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
  env: Readonly<Record<string, string | undefined>>;
  onWake: () => void;
  statuses: string[];
  fail: "GET" | "POST";
  pulls: PullSnapshot[];
  wal: QueueWal | null | undefined;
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
      onWake?.();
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
  const readState = () => wal ?? null;
  const deps = {
    env: env ?? {},
    runCheck: () => "b".repeat(40),
    github,
    repo: "o/r",
    readState,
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
        "overlap: no overlaps for #5",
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
    assert.equal(q.lines.at(-1), "overlap: no overlaps for #5");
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

const heldState = (dir: string) => {
  const release = tryLock(join(dir, "state.lock"), 0);
  assert.ok(release);
  return release;
};
const records = (dir: string) => readRecords(dir).map(({ record }) => record);
const registration = (thread: string, head = HEAD) => ({
  repo: "o/r",
  pr: 5,
  head,
  thread,
  labels: ["land"],
  inspect: "check",
});

void test("accepted enqueue registers, preserves the wait hint, and scopes withdrawal to the caller", async (t) => {
  const { env, dir } = watchHome(t, "running");
  const q = queue({ env, pulls: [pull(5, ["land"])] });
  assert.equal(await q.run(...enqueue, "--urgent"), 0);
  assert.deepEqual(records(dir)[0]?.watch?.labels, ["land", "land-urgent"]);
  assert.equal(records(dir)[0]?.watch?.thread, env.T3CODE_THREAD_ID);
  assert.ok(!JSON.stringify(records(dir)).includes(env.GH_TOKEN));
  assert.match(q.lines.join("\n"), /next: run in background: .* wait 5 /u);
  assert.equal(await queue({ env: { ...env, T3CODE_THREAD_ID: "other" } }).run("withdraw", "5"), 0);
  assert.equal(records(dir)[0]?.watch?.thread, env.T3CODE_THREAD_ID);
  assert.equal(await q.run("withdraw", "5"), 0);
  assert.deepEqual(records(dir), []);
});

void test("a rejected enqueue with a running service records nothing", async (t) => {
  const { env, dir } = watchHome(t, "running");
  assert.equal(await queue({ env, pulls: [pull(5, [], { isDraft: true })] }).run(...enqueue), 1);
  assert.deepEqual(records(dir), []);
});

void test("B2: a status reader holding state.lock is no running service", async (t) => {
  const { env, dir } = watchHome(t, "stopped");
  const release = heldState(dir);
  t.after(release);
  const q = queue({ env });
  assert.equal(await q.run(...enqueue), 0);
  assert.equal(q.posts(), 1);
  assert.deepEqual(records(dir), []);
});

void test("the absent or invalid marker and unknown caller do not create watch state", async (t) => {
  const absent = watchHome(t, "absent");
  assert.equal(await queue({ env: absent.env }).run(...enqueue), 0);
  assert.throws(() => readFileSync(join(absent.dir, "state.lock")), { code: "ENOENT" });
  const stopped = watchHome(t, "stopped");
  mkdirSync(join(stopped.dir, "enabled"));
  assert.equal(await queue({ env: stopped.env }).run(...enqueue), 0);
  assert.deepEqual(records(stopped.dir), []);
  const enabled = watchHome(t, "enabled");
  assert.equal(await queue({ env: { ...enabled.env, T3CODE_THREAD_ID: " " } }).run(...enqueue), 0);
  assert.deepEqual(records(enabled.dir), []);
});

void test("a stopped enabled service keeps registration even when wake fails", async (t) => {
  const { env, dir } = watchHome(t, "enabled");
  const warnings = t.mock.method(console, "error", () => {});
  assert.equal(await queue({ env, fail: "POST" }).run(...enqueue), 1);
  assert.equal(records(dir)[0]?.watch?.thread, env.T3CODE_THREAD_ID);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /queue-watch.*stopped.*action:/u);
});

void test("R1: retries after wake preserve replacements and newer completed watches", async (t) => {
  for (const finish of ["active", "notice", "merged"] as const) {
    const { env, dir } = watchHome(t, "enabled");
    const release = heldState(dir);
    let expected: ReturnType<typeof records> = [];
    const q = queue({
      env,
      onWake: () => {
        release();
        const replacement = addWatch(dir, registration("thread-b", "b".repeat(40)), Date.now());
        if (finish !== "active")
          endWatch(dir, replacement, finish === "notice" ? { outcome: "closed", url: "" } : undefined, Date.now());
        expected = records(dir);
      },
    });
    assert.equal(await q.run(...enqueue), 0);
    assert.deepEqual(records(dir), expected, finish);
    if (finish === "active") assert.equal(expected[0]?.watch?.thread, "thread-b");
  }
});

void test("an unchanged busy record can be retried after wake; a replaced record survives withdraw", async (t) => {
  const { env, dir } = watchHome(t, "running");
  let release = heldState(dir);
  const pulls = [pull(5, ["land"]), pull(6, ["land"])];
  assert.equal(await queue({ env, pulls, onWake: () => release() }).run(...enqueue), 0);
  assert.equal(records(dir)[0]?.watch?.thread, env.T3CODE_THREAD_ID);
  release = heldState(dir);
  let replacement: ReturnType<typeof addWatch> | undefined;
  const q = queue({ env, pulls, onWake: () => {
    release();
    replacement = addWatch(dir, registration(env.T3CODE_THREAD_ID, "b".repeat(40)), Date.now());
  } });
  assert.equal(await q.run("withdraw", "5"), 0);
  assert.deepEqual(records(dir)[0]?.watch, replacement);
});

void test("withdraw preserves another thread's pending notice and delivered history", async (t) => {
  const { env, dir } = watchHome(t, "stopped");
  const result = { outcome: "closed", url: "" };
  const delivered = addWatch(dir, registration("thread-c"), Date.now());
  endWatch(dir, delivered, result, Date.now());
  const notice = records(dir)[0]?.pending[0];
  assert.ok(notice);
  assert.equal(markDelivered(dir, notice, Date.now()), true);
  const other = addWatch(dir, registration("thread-b"), Date.now());
  endWatch(dir, other, result, Date.now());
  const own = addWatch(dir, registration(env.T3CODE_THREAD_ID), Date.now());
  endWatch(dir, own, result, Date.now());
  assert.equal(await queue({ env }).run("withdraw", "5"), 0);
  assert.deepEqual(records(dir)[0]?.pending.map(({ id }) => id), [other.id]);
  assert.equal(records(dir)[0]?.delivered[0]?.notice.id, delivered.id);
});

void test("unreadable registration state keeps bytes and the wake result", async (t) => {
  const { env, dir } = watchHome(t, "enabled");
  const path = join(dir, "watches", "o~r~5.json");
  writeFileSync(path, "invalid");
  const warnings = t.mock.method(console, "error", () => {});
  const q = queue({ env });
  assert.equal(await q.run(...enqueue), 0);
  assert.equal(q.posts(), 1);
  assert.equal(readFileSync(path, "utf8"), "invalid");
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /queue-watch.*action:/u);
});
