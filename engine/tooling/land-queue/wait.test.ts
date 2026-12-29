import assert from "node:assert/strict";
import { test } from "node:test";

import { formatFailureSummary } from "./classify.ts";
import { runCli } from "./cli.ts";
import { createGitHub } from "./github.ts";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const MERGE = "c".repeat(40);
const JOB = "https://example.com/jobs/1";
const COMMENTS = "/issues/5/comments?per_page=100&page=1";
const pull = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: "A change",
  state: "open",
  draft: false,
  head: { sha: HEAD, ref: "feature", repo: { full_name: "o/r" } },
  base: { ref: "main" },
  labels: [{ name: "Land-Urgent" }],
  merged: false,
  ...over,
});
const merged = { state: "closed", merged: true, merge_commit_sha: MERGE };
const unqueued = { labels: [] };
const failure = (pr = 5, headSha = HEAD, reason = "conflict") =>
  formatFailureSummary({
    pr,
    headSha,
    requestId: "batch-1",
    jobUrl: JOB,
    lines: [`Removed from the land queue: ${reason}`, "Conflicting file"],
  });

function setup(answer: (path: string, etag: string | null, now: number) => unknown) {
  const lines: string[] = [];
  const sleeps: number[] = [];
  const reads: [string, string | null][] = [];
  let now = 0;
  const github = createGitHub({
    repo: "o/r",
    token: "test-token",
    retryBudgetMs: 0,
    transport: (url, init) => {
      assert.equal(init.method, "GET");
      const path = url.replace("https://api.github.com/repos/o/r", "");
      const etag = new Headers(init.headers).get("If-None-Match");
      reads.push([path, etag]);
      const result = answer(path, etag, now);
      return Promise.resolve(result instanceof Response ? result : Response.json(result));
    },
  });
  const run = (...args: string[]) =>
    runCli(["wait", ...args], {
      repo: "o/r",
      github,
      out: (line) => void lines.push(line),
      sleep: (ms: number) => {
        sleeps.push(ms);
        now += ms;
        return Promise.resolve();
      },
      now: () => now,
    });
  return { run, lines, sleeps, reads, github };
}

const cases = [
  {
    code: 0,
    over: merged,
    human: `merged: #5 head=${HEAD} merge_commit=${MERGE}`,
    json: { outcome: "merged", pr: 5, head: HEAD, mergeCommit: MERGE },
  },
  {
    code: 1,
    over: unqueued,
    comments: [failure()],
    human: `ejected: #5 head=${HEAD} reason=conflict job=${JOB}`,
    json: {
      outcome: "ejected",
      pr: 5,
      head: HEAD,
      reason: "conflict",
      jobUrl: JOB,
      details: ["Conflicting file"],
    },
  },
  {
    code: 2,
    over: { state: "closed" },
    human: `closed: #5 head=${HEAD}`,
    json: { outcome: "closed", pr: 5, head: HEAD },
  },
  {
    code: 3,
    over: merged,
    args: ["--head", OLD],
    human: `head-changed: #5 expected=${OLD} actual=${HEAD}`,
    json: { outcome: "head-changed", pr: 5, head: HEAD, expectedHead: OLD },
  },
  {
    code: 4,
    over: unqueued,
    comments: [failure(5, OLD)],
    human: `withdrawn: #5 head=${HEAD}`,
    json: { outcome: "withdrawn", pr: 5, head: HEAD },
  },
  {
    code: 8,
    over: {},
    args: ["6", "5", "--timeout", "1"],
    human: "timeout: #5, #6",
    json: { outcome: "timeout", pr: null, head: null, prs: [5, 6] },
  },
];

for (const { code, over, args = [], comments, human, json } of cases) {
  for (const asJson of [false, true]) {
    void test(`wait reports ${json.outcome} with exit code ${code} in ${asJson ? "JSON" : "text"}`, async () => {
      const waiter = setup((path) => {
        if (path === COMMENTS && comments !== undefined) return comments;
        assert.match(path, /^\/pulls\/[56]$/u);
        return pull(Number(path.split("/").at(-1)), over);
      });
      assert.equal(await waiter.run("5", ...args, ...(asJson ? ["--json"] : [])), code);
      assert.equal(waiter.lines.length, 1);
      assert.deepEqual(
        asJson ? JSON.parse(waiter.lines[0] ?? "") : waiter.lines[0],
        asJson ? json : human,
      );
      const expectedSleeps = code === 4 ? [3000] : code === 8 ? [1000] : [];
      assert.deepEqual(waiter.sleeps, expectedSleeps);
    });
  }
}

void test("wait checks PRs in input order and exits when a middle PR is ejected", async () => {
  const waiter = setup((path) => {
    if (path === "/issues/20/comments?per_page=100&page=1")
      return [failure(20, HEAD, "earlier"), failure(20, HEAD, "latest"), failure(20, OLD)];
    const pr = Number(path.split("/").at(-1));
    return pull(pr, pr === 20 ? unqueued : {});
  });
  assert.equal(await waiter.run("10", "20", "30", "10"), 1);
  assert.deepEqual(waiter.lines, [`ejected: #20 head=${HEAD} reason=latest job=${JOB}`]);
  assert.deepEqual(
    waiter.reads.map(([path]) => path),
    ["/pulls/10", "/pulls/20", "/pulls/30", "/issues/20/comments?per_page=100&page=1"],
  );
  assert.deepEqual(waiter.sleeps, []);
});

void test("wait rechecks comments once after the label is removed, within the timeout", async () => {
  const waiter = setup((path, _, now) =>
    path === COMMENTS ? (now ? [failure()] : []) : pull(5, unqueued),
  );
  assert.equal(await waiter.run("5", "--timeout", "2"), 1);
  assert.deepEqual(waiter.sleeps, [2000]);
  assert.deepEqual(
    waiter.reads.map(([path]) => path),
    ["/pulls/5", COMMENTS, COMMENTS],
  );
});

void test("wait reuses REST ETags and progresses through the polling intervals", async () => {
  const waiter = setup((path, etag, now) => {
    assert.equal(path, "/pulls/5");
    assert.equal(etag, now === 0 ? null : '"queued"');
    if (now === 0) return Response.json(pull(5), { headers: { etag: '"queued"' } });
    return now < 67_000 ? new Response(null, { status: 304 }) : pull(5, merged);
  });
  assert.equal(await waiter.run("5"), 0);
  assert.deepEqual(waiter.sleeps, [15_000, 22_000, 30_000]);
  assert.equal(waiter.reads.length, 4);
});

void test("wait clamps the first polling intervals to the configured interval", async () => {
  const waiter = setup((_, __, now) => pull(5, now >= 10_000 ? merged : {}));
  assert.equal(await waiter.run("5", "--interval", "5"), 0);
  assert.deepEqual(waiter.sleeps, [5000, 5000]);
});

void test("failure comments are paginated and parse summary, fallback, and job lines", async () => {
  const { github } = setup((path) => {
    if (path === COMMENTS) return Array.from({ length: 100 }, () => ({ body: "Unrelated" }));
    assert.equal(path, "/issues/5/comments?per_page=100&page=2");
    return [
      { body: `<!-- ao-land-failure: 5:${HEAD}:fail -->\nFAIL: tests\nDetails\nJob: ${JOB}` },
      { body: `<!-- ao-land-failure: 5:${HEAD}:fallback -->\nJob: ${JOB}\n\nFallback\nDetails` },
      { body: `<!-- ao-land-failure: 5:${HEAD}:imprecise-->\nIgnore` },
    ];
  });
  const common = { pr: 5, headSha: HEAD, jobUrl: JOB, details: ["Details"] };
  assert.deepEqual(await github.failureCommentsRest(5), [
    { ...common, requestId: "fail", reason: "FAIL: tests" },
    { ...common, requestId: "fallback", reason: "Fallback" },
  ]);
});

void test("wait rejects malformed merged status", async () => {
  const malformed = [
    [{ merged: "false" }, /malformed.*merged/u],
    [{ ...merged, state: "open" }, /malformed.*merged/u],
    [{ ...merged, merge_commit_sha: undefined }, /malformed merge commit sha/u],
    [{ ...merged, merge_commit_sha: "invalid" }, /malformed merge commit sha/u],
  ] as const;
  for (const [over, message] of malformed) {
    const waiter = setup(() => pull(5, over));
    await assert.rejects(waiter.run("5"), message);
    assert.deepEqual(waiter.lines, []);
  }
});

void test("wait rejects invalid arguments before making requests", async () => {
  const waiter = setup(() => assert.fail("unexpected request"));
  const invalid = [
    [],
    ["0"],
    ["-1"],
    ["2.5"],
    ["3e2"],
    ["9007199254740992"],
    ["5", "oops"],
    ["5", "6", "--head", HEAD],
    ["5", "--head", "bad"],
    ["5", "--urgent"],
    ["5", "--interval", "1"],
    ["5", "--interval", "999"],
    ["5", "--timeout", "0"],
  ];
  for (const args of invalid) await assert.rejects(waiter.run(...args), /usage:|Unknown option/u);
  assert.deepEqual(waiter.reads, []);
});
