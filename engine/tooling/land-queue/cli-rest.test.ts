import assert from "node:assert/strict";
import { test } from "node:test";

import { runCli, type CliDeps } from "./cli.ts";
import { createGitHub } from "./github.ts";
import { DEFAULT_REQUIRED_PR_CHECKS } from "./pr-checks.ts";

const TOKEN = "ghs_secret_token";
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const MARKED = `<!-- ao-land-head: ${HEAD} -->`;
const LABELLED = "2026-01-02T00:00:00Z";
const THREADS_QUERY = /pullRequest\(number:\$number\)\{reviewThreads/u;

type Json = Record<string, unknown>;
type Thread = { isResolved: boolean };

const pull = (number: number, over: Json = {}): Json => ({
  number,
  title: "t",
  body: null,
  state: "open",
  draft: false,
  head: { sha: HEAD, ref: `branch-${number}`, repo: { full_name: "O/R" } },
  base: { ref: "main", sha: "b".repeat(40) },
  labels: [],
  ...over,
});
const queued = (number: number, over: Json = {}) =>
  pull(number, { labels: [{ name: "land" }], body: MARKED, ...over });
const on = (ref: string) => ({ base: { ref, sha: OTHER } });
const labeled = (name: string, created_at = LABELLED) => ({
  event: "labeled",
  label: { name },
  created_at,
});

type Setup = Partial<{
  runCheck: CliDeps["runCheck"];
  failStatus: boolean;
  onRead: (path: string) => void;
  pulls: Json[];
  comments: Record<number, unknown>;
  threads: Record<number, Thread[]>;
  events: Record<number, unknown[]>;
  graphql: unknown;
  replies: Record<string, unknown>;
}>;

const LIMIT = { errors: [{ type: "RATE_LIMIT", message: `API rate limit exceeded ${TOKEN}` }] };

function forge(setup: Setup = {}) {
  const { pulls = [pull(5)], comments = {}, threads = {}, events = {}, replies = {} } = setup;
  const [reads, writes, lines]: [string[], string[], string[]] = [[], [], []];
  const payloads: unknown[] = [];
  const bodies: unknown[] = [];
  let graphql = 0;
  const reply = (path: string, search: URLSearchParams): unknown => {
    const page = Number(search.get("page") ?? 1);
    const size = Number(search.get("per_page") ?? 30);
    const cut = (rows: unknown[]) => rows.slice((page - 1) * size, page * size);
    const [, kind, id, leaf] = /^\/repos\/o\/r\/(\w+)(?:\/(\d+))?(?:\/(\w+))?/u.exec(path) ?? [];
    if (kind === "actions") return { workflow_runs: [{ status: "queued" }] };
    if (kind === "commits") return PASSING;
    if (leaf === "comments") return comments[Number(id)] ?? [];
    if (leaf === "events") return cut(events[Number(id)] ?? []);
    if (id !== undefined) return pulls.find((item) => item["number"] === Number(id));
    assert.equal(search.get("state"), "open");
    return cut(pulls.filter((item) => item["state"] === "open"));
  };
  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    retryBudgetMs: 0,
    transport: (url, init) => {
      const { pathname, search, searchParams } = new URL(url);
      if (pathname === "/graphql") {
        graphql += 1;
        const { query, variables } = JSON.parse(init.body as string) as {
          query: string;
          variables: { number: number };
        };
        if (query.includes("pullRequests(states:OPEN"))
          return Promise.resolve(Response.json(LIMIT));
        assert.match(query, THREADS_QUERY);
        const nodes = threads[variables.number];
        const reviewThreads = { nodes, pageInfo: { hasNextPage: false } };
        const found = { data: { repository: { pullRequest: { reviewThreads } } } };
        return Promise.resolve(Response.json(nodes ? found : (setup.graphql ?? LIMIT)));
      }
      const path = pathname.replace("/repos/o/r/", "") + search;
      (init.method === "GET" ? reads : writes).push(`${init.method} ${path}`);
      setup.onRead?.(path);
      if (path.startsWith("statuses/")) {
        payloads.push(JSON.parse(init.body as string));
        if (setup.failStatus === true)
          return Promise.resolve(new Response("denied", { status: 403 }));
      }
      if (init.method === "PATCH") bodies.push((JSON.parse(init.body as string) as Json)["body"]);
      if (init.method !== "GET") return Promise.resolve(Response.json({}));
      const answer = path in replies ? replies[path] : reply(pathname, searchParams);
      return Promise.resolve(answer instanceof Response ? answer : Response.json(answer));
    },
  });
  const deps = {
    env: {},
    runCheck: (bin: string, args: string[], cwd: string) =>
      bin === "git" ? OTHER : (setup.runCheck?.(bin, args, cwd) ?? ""),
    github,
    repo: "o/r",
    readState: () => null,
    out: (l: string) => void lines.push(l),
  };
  const run = (...argv: string[]) => runCli(argv, deps);
  const states = async () => {
    assert.equal(await run("status", "--json"), 0);
    const { queued: rows } = JSON.parse(lines.at(-1) ?? "") as {
      queued: { number: number; state: string }[];
    };
    return rows.map(({ number, state }) => [number, state]);
  };
  return { run, states, reads, writes, lines, github, payloads, bodies, graphql: () => graphql };
}

const enqueue = ["enqueue", "5", "--head", HEAD];
const PASSING = {
  total_count: DEFAULT_REQUIRED_PR_CHECKS.length,
  check_runs: DEFAULT_REQUIRED_PR_CHECKS.map((name, index) => ({
    id: index + 1,
    name,
    status: "completed",
    conclusion: "success",
    completed_at: null,
    html_url: null,
  })),
};

void test("enqueue lands a clean pull while GraphQL is exhausted", async () => {
  const f = forge();
  assert.equal(await f.run(...enqueue), 0);
  assert.deepEqual(f.lines.slice(0, -2), [
    `enqueued: #5 head=${HEAD} label=land`,
    `next: run in background: node engine/tooling/land-queue/cli.ts wait 5 --head ${HEAD} (stop watching #5 in other PR-watch tools)`,
  ]);
  assert.deepEqual(f.reads.slice(0, 2), ["GET pulls/5", "GET pulls/5/comments?per_page=1"]);
  assert.deepEqual(f.writes, [`POST statuses/${HEAD}`, "PATCH pulls/5", "POST issues/5/labels"]);
  assert.equal(f.graphql(), 1);
  assert.match(f.lines.at(-2) ?? "", /read incomplete/u);
  assert.match(f.lines.at(-1) ?? "", /^stale-main: unavailable \(/u);
});

void test("enqueue never assumes that review comments are resolved", async () => {
  const comments = { 5: [{ id: 1 }] };
  const failures = [LIMIT, { errors: [{ type: "RATE_LIMITED" }] }, { errors: ["x"] }, {}];
  for (const graphql of [...failures, { data: { repository: { pullRequest: null } } }]) {
    const f = forge({ comments, graphql });
    await assert.rejects(f.run(...enqueue));
    assert.deepEqual([f.writes, f.lines, f.graphql()], [[], [], 1]);
  }
  const open = forge({ comments, threads: { 5: [{ isResolved: true }, { isResolved: false }] } });
  assert.equal(await open.run(...enqueue), 1);
  assert.deepEqual([open.lines, open.writes], [["rejected: #5 unresolved-threads"], []]);
  const resolved = forge({ comments, threads: { 5: [{ isResolved: true }] } });
  assert.equal(await resolved.run(...enqueue), 0);
  assert.equal(resolved.graphql(), 3);
});

void test("enqueue rejects a pull whose REST metadata is not admissible", async () => {
  const cases: [Json, string][] = [
    [{ state: "closed" }, "not-open"],
    [{ draft: true }, "draft"],
    [{ head: { sha: HEAD, ref: "x", repo: null } }, "fork"],
    [{ head: { sha: HEAD, ref: "x" } }, "fork"],
    [{ head: { sha: HEAD, ref: "x", repo: { full_name: "evil/r" } } }, "fork"],
    [{ head: { sha: OTHER, ref: "x", repo: { full_name: "o/r" } } }, "land-head-mismatch"],
    [{ labels: [{ name: "Hold" }] }, "hold-label"],
  ];
  for (const [over, reason] of cases) {
    const f = forge({ pulls: [pull(5, over)] });
    assert.equal(await f.run(...enqueue), 1);
    assert.deepEqual([f.lines, f.writes], [[`rejected: #5 ${reason}`], []]);
  }
});

void test("malformed or failed REST reads stop enqueue before any write", async () => {
  const pulls: unknown[] = [null, [], {}, pull(6)];
  const fields: Json[] = [
    { state: "OPEN" },
    { state: "merged" },
    { state: null },
    { draft: undefined },
    { draft: "false" },
    { head: null },
    { head: { sha: "abc", ref: "x", repo: null } },
    { head: { sha: HEAD, ref: "x", repo: {} } },
    { base: {} },
    { base: { ref: "main", sha: "bad" } },
    { labels: null },
    { labels: ["hold"] },
    { body: 1 },
    { title: null },
  ];
  const failed = () => Response.json({ message: "no" }, { status: 502 });
  for (const answer of [...pulls, ...fields.map((over) => pull(5, over)), failed()]) {
    const f = forge({ replies: { "pulls/5": answer } });
    await assert.rejects(f.run(...enqueue), /malformed|failed \(502\)/u, JSON.stringify(answer));
    assert.deepEqual([f.writes, f.lines], [[], []]);
  }
  for (const answer of [null, {}, { message: "x" }, "", failed()]) {
    const f = forge({ replies: { "pulls/5/comments?per_page=1": answer } });
    await assert.rejects(f.run(...enqueue), /malformed|failed \(502\)/u);
    assert.deepEqual([f.writes, f.graphql()], [[], 0]);
  }
});

void test("a stacked enqueue checks its open ancestors and no other pull", async () => {
  const pulls = [pull(5, on("branch-4")), pull(4, on("branch-3")), pull(3), pull(9)];
  const f = forge({ pulls, comments: { 9: [{ id: 1 }] } });
  assert.equal(await f.run(...enqueue), 0);
  const checked = f.reads.filter((path) => path.includes("/comments"));
  assert.deepEqual(
    checked,
    [5, 4, 3, 5, 4, 3].map((n) => `GET pulls/${n}/comments?per_page=1`),
  );
  const unknown = forge({ pulls, comments: { 3: [{ id: 1 }] } });
  await assert.rejects(unknown.run(...enqueue), /rate limit exhausted/u);
  assert.deepEqual(unknown.writes, []);
  const orphan = forge({ pulls: [pull(5, on("branch-4")), pull(4, { state: "closed" })] });
  assert.equal(await orphan.run(...enqueue), 1);
  assert.deepEqual(orphan.lines, ["rejected: #5 unknown-base-branch"]);
  const cycle = forge({ pulls: [pull(5, on("branch-4")), pull(4, on("branch-5"))] });
  assert.equal(await cycle.run(...enqueue), 1);
  assert.deepEqual(cycle.lines, ["rejected: #5 base-branch-cycle"]);
});

void test("withdraw needs no GraphQL, even with review comments", async () => {
  const f = forge({ pulls: [queued(5), queued(6)], comments: { 5: [{ id: 1 }], 6: [{ id: 2 }] } });
  assert.equal(await f.run("withdraw", "5"), 0);
  assert.deepEqual(f.writes, ["DELETE issues/5/labels/land"]);
  assert.deepEqual(f.reads.slice(0, 2), [
    "GET pulls/5",
    "GET pulls?state=open&per_page=100&page=1",
  ]);
  assert.match(f.reads[2] ?? "", /^GET actions\/workflows/u);
  assert.equal(f.graphql(), 0);
});

void test("status orders the queue by its last queue label", async () => {
  const events = {
    5: [
      labeled("land", "2026-01-01T00:00:00Z"),
      { event: "unlabeled", label: { name: "land" }, created_at: "2026-01-09T00:00:00Z" },
      labeled("LAND", "2026-01-05T00:00:00Z"),
      labeled("bug", "2026-01-06T00:00:00Z"),
      { event: "head_ref_force_pushed" },
    ],
    6: [...Array.from({ length: 100 }, () => labeled("bug")), labeled("land-urgent", LABELLED)],
  };
  const f = forge({ pulls: [queued(5), queued(6), queued(7), pull(8)], events });
  assert.deepEqual(await f.states(), [
    [6, "ready"],
    [5, "ready"],
    [7, "ready"],
  ]);
  assert.equal(f.graphql(), 0);
  assert.ok(!f.reads.some((path) => /\/8\//u.test(path)));
  assert.equal(await f.github.queuedAtRest(5), Date.parse("2026-01-05T00:00:00Z"));
  assert.equal(await f.github.queuedAtRest(7), NaN);
});

void test("status reports threads that it cannot verify and holds their children", async () => {
  const pulls = [queued(5), queued(6, on("branch-5")), queued(7), queued(8, { draft: true })];
  const comments = { 5: [{ id: 1 }], 7: [{ id: 2 }], 8: [{ id: 3 }] };
  const f = forge({ pulls, comments, threads: { 7: [{ isResolved: false }] } });
  assert.deepEqual(await f.states(), [
    [5, "unverified-threads"],
    [6, "waiting-for-base:#5"],
    [7, "unresolved-threads"],
    [8, "draft"],
  ]);
  const unlabelled = forge({ pulls: [pull(5), queued(6, on("branch-5"))], comments });
  assert.deepEqual(await unlabelled.states(), [[6, "waiting-for-base:#5"]]);
});

void test("open pulls are read to the last page and never twice", async () => {
  const pulls = Array.from({ length: 101 }, (_, index) => pull(index + 1));
  const f = forge({ pulls });
  assert.equal((await f.github.openPullsRest()).length, 101);
  assert.equal(f.reads.length, 2);
  const moved = forge({
    pulls,
    replies: { "pulls?state=open&per_page=100&page=2": [pulls[99], pulls[100]] },
  });
  assert.equal((await moved.github.openPullsRest()).length, 101);
  const full = Response.json(pulls.slice(0, 100));
  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    transport: () => Promise.resolve(full.clone()),
  });
  await assert.rejects(github.openPullsRest(), /exceeded 50 pages/u);
});

void test("an exhausted GraphQL quota fails once with a clear, redacted error", async () => {
  for (const type of ["RATE_LIMIT", "RATE_LIMITED"]) {
    let calls = 0;
    const github = createGitHub({
      repo: "o/r",
      token: TOKEN,
      transport: () => {
        calls += 1;
        return Promise.resolve(Response.json({ errors: [{ type, message: `spent ${TOKEN}` }] }));
      },
    });
    const error = await github.pull(5).then(() => assert.fail(), String);
    assert.match(error, /GitHub GraphQL failed \(rate limit exhausted\).*spent \*\*\*/u);
    assert.deepEqual([calls, error.includes(TOKEN)], [1, false]);
  }
});

void test("public status excludes accounts, providers, models, paths, identifiers and findings", async () => {
  const secrets =
    "account=private provider=vendor model=example /home/user host_id=x ledger_id=y run_id=z finding=private";
  const f = forge({ runCheck: () => `${secrets}\nrounds=3 xfam=1\n${secrets}` });
  assert.equal(await f.run(...enqueue, "--risk", "high", "--ref", secrets), 0);
  assert.deepEqual(f.payloads, [
    {
      context: "ao/review-gate",
      state: "success",
      description: "v1 pr=#5 mode=review risk=h rounds=3 xfam=1 base=bbbbbbbbbbbb",
    },
  ]);
});

void test("failed status POST leaves the marker and labels untouched", async () => {
  const f = forge({ failStatus: true, pulls: [queued(5, { body: null })] });
  await assert.rejects(f.run(...enqueue, "--urgent"), /403/u);
  assert.deepEqual(f.writes, [`POST statuses/${HEAD}`]);
});

void test("a land-check hold reaches the caller before any write", async () => {
  const f = forge({
    runCheck: () => {
      throw new Error("action: hold landing");
    },
  });
  await assert.rejects(f.run(...enqueue), /action: hold landing/u);
  assert.deepEqual(f.writes, []);
});

void test("enqueue forwards the repo name and rejects it on mechanical releases", async () => {
  const f = forge({
    runCheck: (bin, args) => {
      if (bin === "git") return "b".repeat(40);
      assert.equal(args[args.indexOf("--repo-name") + 1], "canonical");
      return "action: land now";
    },
  });
  assert.equal(await f.run(...enqueue, "--repo-name", "canonical"), 0);
  const release = forge();
  await assert.rejects(
    release.run(...enqueue, "--mechanical-release", "--repo-name", "canonical"),
    /remove .*--repo-name/u,
  );
  assert.deepEqual(release.writes, []);
});

void test("real review receipt exposes only the cross-family bit and minimum round count", async () => {
  const f = forge({
    runCheck: () =>
      `review receipt: cross-family openai -> google; run private-123; author role implementer; head ${HEAD}\naction: land now`,
  });
  assert.equal(await f.run(...enqueue), 0);
  assert.deepEqual(f.payloads, [
    {
      context: "ao/review-gate",
      state: "success",
      description: "v1 pr=#5 mode=review risk=m rounds=1 xfam=1 base=bbbbbbbbbbbb",
    },
  ]);
});

void test("a pull request that changed during land-check gets nothing published", async () => {
  const changes: Json[] = [
    { head: { ref: "feature-5", sha: OTHER } },
    on("release"),
    { labels: [{ name: "hold" }] },
    { labels: [{ name: "land-urgent" }] },
    { draft: true },
  ];
  for (const change of changes) {
    const pulls = [pull(5)];
    const f = forge({
      pulls,
      runCheck: () => {
        pulls[0] = pull(5, change);
        return "";
      },
    });
    assert.equal(await f.run(...enqueue), 1, JSON.stringify(change));
    assert.deepEqual(f.writes, [], JSON.stringify(change));
  }
});

void test("a body edit made during land-check survives the publish", async () => {
  const pulls = [pull(5)];
  const f = forge({
    pulls,
    runCheck: () => {
      pulls[0] = pull(5, { body: "edited meanwhile" });
      return "";
    },
  });
  assert.equal(await f.run(...enqueue), 0);
  assert.deepEqual(f.bodies, [`edited meanwhile\n\n<!-- ao-land-head: ${HEAD} -->`]);
});

void test("a busy review ledger publishes nothing and prints the same enqueue to retry", async () => {
  const busy = [
    Object.assign(new Error("spawnSync orch ETIMEDOUT"), { code: "ETIMEDOUT" }),
    new Error("reviews lock busy for >780s (ledger.lock)"),
    new Error("action: wait for the orch process, then rerun; the lock stayed busy"),
  ];
  for (const error of busy) {
    const f = forge({
      runCheck: () => {
        throw error;
      },
    });
    await assert.rejects(f.run(...enqueue, "--urgent", "--ref", "o/r#5"), {
      message: `${error.message}; the review ledger is busy; action: retry node engine/tooling/land-queue/cli.ts enqueue 5 --head ${HEAD} --urgent --ref 'o/r#5'`,
    });
    assert.deepEqual(f.writes, []);
  }
});

void test("changes made during the second eligibility read are seen before publishing", async () => {
  for (const [change, code] of [
    [{ body: "late edit" }, 0],
    [{ labels: [{ name: "land-urgent" }] }, 1],
  ] as const) {
    const pulls = [pull(5)];
    let waited = false;
    const f = forge({
      pulls,
      onRead: (path) => {
        if (waited && path.includes("check-runs")) pulls[0] = pull(5, change);
      },
      runCheck: () => {
        waited = true;
        return "";
      },
    });
    assert.equal(await f.run(...enqueue), code);
    if (code === 1) assert.deepEqual(f.writes, []);
    else assert.deepEqual(f.bodies, [`late edit\n\n<!-- ao-land-head: ${HEAD} -->`]);
  }
});
