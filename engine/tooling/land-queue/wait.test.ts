import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bot,
  COMMENTS,
  events,
  FAILED,
  failure,
  HEAD,
  JOB,
  MERGE,
  merged,
  OLD,
  pull,
  QUEUED,
  queued,
  REQUEUED,
  setup,
  unqueued,
} from "./wait-fixture.ts";
import { ejectionNext } from "./wait.ts";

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
    human: [
      `ejected: #5 head=${HEAD} reason=conflict job=${JOB}`,
      "detail: Conflicting file",
      `next: ${ejectionNext(5, HEAD, "conflict", JOB)}`,
    ].join("\n"),
    json: {
      outcome: "ejected",
      pr: 5,
      head: HEAD,
      reason: "conflict",
      jobUrl: JOB,
      details: ["Conflicting file"],
      next: ejectionNext(5, HEAD, "conflict", JOB),
    },
  },
  {
    code: 5,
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
        if (path === events()) return [queued()];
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
      const expectedSleeps = code === 4 ? [3000] : code === 8 ? [750] : [];
      assert.deepEqual(waiter.sleeps, expectedSleeps);
    });
  }
}

void test("wait checks PRs in input order and exits when a middle PR is ejected", async () => {
  const waiter = setup((path) => {
    if (path === events(20)) return [queued()];
    if (path === "/issues/20/comments?per_page=100&page=1")
      return [
        failure(20, HEAD, "latest"),
        failure(20, HEAD, "earlier", REQUEUED),
        failure(20, OLD),
      ];
    const pr = Number(path.split("/").at(-1));
    return pull(pr, pr === 20 ? unqueued : {});
  });
  assert.equal(await waiter.run("10", "20", "30", "10"), 1);
  assert.deepEqual(waiter.lines, [
    [
      `ejected: #20 head=${HEAD} reason=latest job=${JOB}`,
      "detail: Conflicting file",
      `next: ${ejectionNext(20, HEAD, "latest", JOB)}`,
    ].join("\n"),
  ]);
  assert.deepEqual(
    waiter.reads.map(([path]) => path),
    ["/pulls/10", "/pulls/20", "/pulls/30", events(20), "/issues/20/comments?per_page=100&page=1"],
  );
  assert.deepEqual(waiter.sleeps, []);
});

void test("wait rechecks comments once after the label is removed, within the timeout", async () => {
  const waiter = setup((path, _, now) =>
    path === events()
      ? [queued()]
      : path === COMMENTS
        ? now
          ? [failure()]
          : []
        : pull(5, unqueued),
  );
  assert.equal(await waiter.run("5", "--timeout", "2"), 1);
  assert.deepEqual(waiter.sleeps, [1500]);
  assert.deepEqual(
    waiter.reads.map(([path]) => path),
    ["/pulls/5", events(), COMMENTS, "/pulls/5", events(), COMMENTS],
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
      bot(
        `<!-- ao-land-failure: 5:${HEAD}:fail -->\nFAIL: tests\nDetails\nJob: details text\nJob: ${JOB}`,
      ),
      bot(`<!-- ao-land-failure: 5:${HEAD}:fallback -->\nJob: ${JOB}\n\nFallback\nDetails`),
      bot(`<!-- ao-land-failure: 5:${HEAD}:imprecise-->\nIgnore`),
    ];
  });
  const common = { pr: 5, headSha: HEAD, createdAt: FAILED, jobUrl: JOB, details: ["Details"] };
  assert.deepEqual(await github.failureCommentsRest(5), [
    {
      ...common,
      requestId: "fail",
      reason: "FAIL: tests",
      details: ["Details", "Job: details text"],
    },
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

void test("grace checks for a merge, closure, or head change before reading comments again", async () => {
  const moved = pull(5, { ...merged, head: { sha: OLD, ref: "feature", repo: null } });
  for (const [next, code] of [
    [pull(5, merged), 0],
    [pull(5, { state: "closed" }), 5],
    [moved, 3],
  ] as const) {
    const waiter = setup((path, _, now) => {
      if (path === events()) return [queued()];
      if (path === COMMENTS) {
        assert.equal(now, 0);
        return [];
      }
      return now ? next : pull(5, unqueued);
    });
    assert.equal(await waiter.run("5", "--head", HEAD), code);
    assert.deepEqual(waiter.sleeps, [3000]);
  }
});

void test("grace returns to polling when the PR is re-labeled", async () => {
  const waiter = setup((path, _, now) => {
    if (path === events()) return [queued()];
    if (path === COMMENTS) {
      assert.equal(now, 0);
      return [];
    }
    return pull(5, now === 0 ? unqueued : now === 3000 ? {} : merged);
  });
  assert.equal(await waiter.run("5"), 0);
  assert.deepEqual(waiter.sleeps, [3000, 15_000]);
});

void test("same-head re-enqueue discards old comments and waits for a new ejection", async () => {
  for (const eject of [false, true]) {
    const waiter = setup((path, _, now) => {
      if (path === events()) return [queued(REQUEUED), queued(), queued("invalid")];
      if (path !== COMMENTS) return pull(5, unqueued);
      const previous = failure(5, HEAD, "previous failure", QUEUED);
      return now && eject
        ? [previous, failure(5, HEAD, "new failure", FAILED, "batch-2")]
        : [previous];
    });
    assert.equal(await waiter.run("5"), eject ? 1 : 4);
    assert.deepEqual(waiter.sleeps, [3000]);
    assert.deepEqual(waiter.lines, [
      eject
        ? [
            `ejected: #5 head=${HEAD} reason=new failure job=${JOB}`,
            "detail: Conflicting file",
            `next: ${ejectionNext(5, HEAD, "new failure", JOB)}`,
          ].join("\n")
        : `withdrawn: #5 head=${HEAD}`,
    ]);
  }
});

void test("withdrawal requires a complete grace period and ignores ejections without a queue event", async () => {
  for (const [time, code, sleep] of [
    ["1", 8, 750],
    ["3", 8, 2250],
    ["4", 4, 3000],
  ] as const) {
    const waiter = setup((path) =>
      path === events() ? [] : path === COMMENTS ? [failure()] : pull(5, unqueued),
    );
    assert.equal(await waiter.run("5", "--timeout", time), code);
    assert.deepEqual(waiter.sleeps, [sleep]);
  }
});

void test("wait follows the next events link even when the first page is short", async () => {
  const next = "/repositories/1/issues/5/events?per_page=100&page=2";
  const waiter = setup((path) => {
    if (path === events())
      return Response.json([queued()], {
        headers: {
          link: `<https://api.github.com${next}>; rel="next"`,
        },
      });
    if (path === next) return [queued(REQUEUED)];
    if (path === COMMENTS) return [failure(5, HEAD, "stale", QUEUED), failure()];
    return pull(5, unqueued);
  });
  assert.equal(await waiter.run("5"), 1);
  assert.ok(waiter.reads.some(([path]) => path === next));
  assert.deepEqual(waiter.sleeps, []);
});

void test("only timestamped bot comments can report an ejection", async () => {
  const authentic = failure();
  const { github } = setup(() => [
    { ...authentic, user: { type: "User" } },
    { ...authentic, user: null },
    { ...authentic, body: null },
    { ...authentic, created_at: "01/03/2026" },
    { ...authentic, created_at: "2026-02-30T00:00:00Z" },
    authentic,
  ]);
  assert.deepEqual(
    (await github.failureCommentsRest(5)).map((c) => c.reason),
    ["conflict"],
  );
});

void test("ejected output bounds details to 5 lines and tailors next step by reason", async () => {
  const details = ["", "  one  ", "two", "three", "four", "five", "six", "seven"];
  const comment = (reason: string) =>
    bot(`<!-- ao-land-failure: 5:${HEAD}:req -->\n${reason}\n${details.join("\n")}\nJob: ${JOB}`);
  const reasons = [
    {
      reason: "conflicts-with-base",
      match: /resolve conflicts against the base branch.*enqueue 5 --head <new-head>/u,
    },
    {
      reason: "conflicts-with-batch",
      match:
        /wait for the competing batch to land, resolve any conflicts with updated base.*enqueue 5 --head <new-head>/u,
    },
    {
      reason: "unresolved-threads",
      match: new RegExp(`resolve open review threads.*enqueue 5 --head ${HEAD}`, "u"),
    },
    {
      reason: `functional-defect in batch b1 (#5)`,
      match: new RegExp(`inspect ${JOB}, fix the defect.*enqueue 5 --head <new-head>`, "u"),
    },
    {
      reason: "hold-label",
      match: new RegExp(
        `wait for the hold label to be removed, then re-enqueue with .*enqueue 5 --head ${HEAD}`,
        "u",
      ),
    },
    {
      reason: "max-requeues",
      match: new RegExp(
        `inspect previous failures \\(see ${JOB}\\), push a new commit to reset the requeue limit.*enqueue 5 --head <new-head>`,
        "u",
      ),
    },
    {
      reason: "ancestor-ejected:#12",
      match:
        /resolve or land ancestor PR #12 first, then re-enqueue with .*enqueue 5 --head <head>/u,
    },
    {
      reason: "waiting-for-base:#12",
      match:
        /resolve or land ancestor PR #12 first, then re-enqueue with .*enqueue 5 --head <head>/u,
    },
    {
      reason: "draft",
      match: new RegExp(`fix draft \\(see ${JOB}\\), verify checks.*enqueue 5 --head ${HEAD}`, "u"),
    },
  ];
  for (const { reason, match } of reasons) {
    const text = setup((path) =>
      path === events() ? [queued()] : path === COMMENTS ? [comment(reason)] : pull(5, unqueued),
    );
    assert.equal(await text.run("5"), 1);
    const lines = (text.lines[0] ?? "").split("\n");
    assert.equal(lines.length, 7);
    assert.equal(lines[0], `ejected: #5 head=${HEAD} reason=${reason} job=${JOB}`);
    assert.deepEqual(lines.slice(1, 6), [
      "detail: one",
      "detail: two",
      "detail: three",
      "detail: four",
      "detail: five",
    ]);
    assert.match(lines[6] ?? "", /^next: /u);
    assert.match(lines[6] ?? "", match);

    const json = setup((path) =>
      path === events() ? [queued()] : path === COMMENTS ? [comment(reason)] : pull(5, unqueued),
    );
    assert.equal(await json.run("5", "--json"), 1);
    assert.equal(json.lines.length, 1);
    const parsed = JSON.parse(json.lines[0] ?? "") as { outcome: string; next: string };
    assert.equal(parsed.outcome, "ejected");
    assert.match(parsed.next, match);
  }
});

void test("ejectionNext omits empty or whitespace jobUrl cleanly", () => {
  for (const empty of ["", "   "]) {
    assert.equal(
      ejectionNext(5, HEAD, "functional-defect in batch b1 (#5)", empty),
      "inspect the failed job, fix the defect, pass CI and review, then re-enqueue with node engine/tooling/land-queue/cli.ts enqueue 5 --head <new-head>",
    );
    assert.equal(
      ejectionNext(5, HEAD, "max-requeues", empty),
      "inspect previous failures, push a new commit to reset the requeue limit, pass CI and review, then re-enqueue with node engine/tooling/land-queue/cli.ts enqueue 5 --head <new-head>",
    );
    assert.equal(
      ejectionNext(5, HEAD, "draft", empty),
      `fix draft, verify checks, then re-enqueue with node engine/tooling/land-queue/cli.ts enqueue 5 --head ${HEAD}`,
    );
  }
});
