import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runCli } from "./cli.ts";
import history from "./fixtures/overlap-history.json" with { type: "json" };
import { createGitHub } from "./github.ts";
import type { QueueWal } from "./state.ts";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const pageInfo = (endCursor: string | null) => ({ hasNextPage: endCursor !== null, endCursor });

const pull = (number: number, paths: string[], options: Record<string, unknown> = {}) => ({
  number,
  state: "OPEN",
  isFork: false,
  headSha: HEAD,
  baseSha: OLD,
  headRef: `branch-${number}`,
  baseRef: "main",
  labels: { nodes: [], pageInfo: pageInfo(null) },
  changedFiles: paths.length,
  files: {
    nodes: paths.map((path) => ({ path, changeType: "MODIFIED" })),
    pageInfo: pageInfo(null),
  },
  ...options,
});

type Row = ReturnType<typeof pull>;
const page = (nodes: Row[], cursor: string | null = null, headSha = HEAD) =>
  Response.json({
    data: {
      repository: {
        pullRequest: { headSha },
        pullRequests: { nodes, pageInfo: pageInfo(cursor) },
      },
    },
  });

function fixture(pages: Response[], wal: QueueWal | null = null, cwd?: string) {
  const reads: unknown[] = [];
  const lines: string[] = [];
  const github = createGitHub({
    repo: "o/r",
    token: "fake-token",
    retryBudgetMs: 0,
    transport: (url, init) => {
      assert.equal(url, "https://api.github.com/graphql");
      assert.equal(init.method, "POST");
      assert.equal(typeof init.body, "string");
      const request = JSON.parse(init.body as string) as { query: string; variables: unknown };
      assert.match(request.query, /pullRequests\(states:OPEN/u);
      assert.match(request.query, /files\(first:/u);
      reads.push(request.variables);
      return Promise.resolve(pages.shift() ?? assert.fail("unexpected page"));
    },
  });
  return {
    reads,
    lines,
    run: (pr = 5, head = HEAD) =>
      runCli(["overlap", String(pr), "--head", head], {
        env: {},
        github,
        repo: "o/r",
        readState: () => wal,
        out: (line) => void lines.push(line),
        ...(cwd === undefined ? {} : { overlapDir: cwd }),
      }),
  };
}

const labels = (...names: string[]) => ({
  nodes: names.map((name) => ({ name })),
  pageInfo: pageInfo(null),
});

void test("overlap uses one paginated read and recommends active, queued, then open PRs", async () => {
  const active: QueueWal = {
    version: 2,
    requeueCounts: {},
    updatedAt: 1,
    probes: [
      {
        lane: 1,
        batchId: "b",
        baseSha: OLD,
        candidateSha: HEAD,
        tempBranch: "land/b",
        attempt: 1,
        infraRetries: 0,
        pulls: [{ number: 8, headSha: HEAD, originalBase: "main", retargeted: true }],
      },
    ],
  };
  const f = fixture(
    [
      page(
        [
          pull(5, ["shared.ts"]),
          pull(9, ["shared.ts"]),
          pull(6, ["shared.ts"], { labels: labels("land") }),
        ],
        "next",
      ),
      page([pull(8, ["shared.ts"]), pull(7, ["other.ts"])]),
    ],
    active,
  );
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.reads, [
    { owner: "o", name: "r", after: null, number: 5 },
    { owner: "o", name: "r", after: "next", number: 5 },
  ]);
  assert.deepEqual(
    f.lines.filter((line) => line.startsWith("overlap:")),
    [
      "overlap: #8 (active) exact: shared.ts",
      "overlap: #6 (queued) exact: shared.ts",
      "overlap: #9 (open) exact: shared.ts",
    ],
  );
  assert.match(f.lines.join("\n"), /action: .*gh pr diff 8 --repo o\/r --name-only/u);
});

void test("overlap skips own ancestors and descendants but checks sibling branches", async () => {
  const wal: QueueWal = {
    version: 1,
    batchId: "b",
    baseSha: OLD,
    candidateSha: HEAD,
    tempBranch: "land/b",
    attempt: 1,
    infraRetries: 0,
    updatedAt: 1,
    requeueCounts: {},
    pulls: [{ number: 4, headSha: HEAD, originalBase: "branch-3", retargeted: true }],
  };
  const f = fixture(
    [
      page([
        pull(3, ["shared.ts"]),
        pull(4, ["shared.ts"], { baseRef: "land/b" }),
        pull(5, ["shared.ts"], { baseRef: "branch-4" }),
        pull(6, ["shared.ts"], { baseRef: "branch-5" }),
        pull(7, ["shared.ts"], { baseRef: "branch-4" }),
      ]),
    ],
    wal,
  );
  assert.equal(await f.run(), 0);
  assert.deepEqual(
    f.lines.filter((line) => line.startsWith("overlap:")),
    ["overlap: #7 (open) exact: shared.ts"],
  );
});

void test("overlap distinguishes empty results, truncated data, and a head changed between pages", async () => {
  const clean = fixture([page([pull(5, ["ours"]), pull(6, ["theirs"])])]);
  assert.equal(await clean.run(), 0);
  assert.equal(clean.lines.length, 2);
  assert.equal(clean.lines[0], "overlap: no overlaps for #5");
  assert.match(clean.lines[1] ?? "", /^stale-main: unavailable \(/u);
  for (const pages of [
    [page([pull(5, ["ours"]), pull(6, ["theirs"], { changedFiles: 2 })])],
    [page([pull(5, ["ours"])], "next"), new Response("forbidden", { status: 403 })],
    [page([pull(5, ["ours"]), pull(6, ["ours"])], "next"), page([], null, OLD)],
  ]) {
    const incomplete = fixture(pages);
    assert.equal(await incomplete.run(), 0);
    assert.match(incomplete.lines.join("\n"), /read incomplete/u);
    assert.doesNotMatch(incomplete.lines.join("\n"), /no overlaps|overlap: #6/u);
    assert.match(incomplete.lines.join("\n"), /action: .*cli\.ts overlap 5 --head/u);
  }
});

void test("overlap sees a rename's old path with local commits and warns if it cannot resolve it", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "land-overlap-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    writeFileSync(join(cwd, "old file"), "contents\n");
    git("add", ".");
    const commit = (message: string) => {
      git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message);
      return git("rev-parse", "HEAD");
    };
    const baseSha = commit("base");
    renameSync(join(cwd, "old file"), join(cwd, "new file"));
    git("add", "-A");
    const headSha = commit("rename");
    const makePage = (base: string) =>
      page([
        pull(5, ["old file"]),
        pull(6, ["new file"], {
          baseSha: base,
          headSha,
          files: {
            nodes: [{ path: "new file", changeType: "RENAMED" }],
            pageInfo: pageInfo(null),
          },
        }),
      ]);
    const found = fixture([makePage(baseSha)], null, cwd);
    assert.equal(await found.run(), 0);
    assert.equal(found.lines[0], "overlap: #6 (open) exact: old file");
    const missing = fixture([makePage(OLD)], null, cwd);
    assert.equal(await missing.run(), 0);
    assert.match(missing.lines.join("\n"), /read incomplete/u);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// The left column is the redesign issue. The fixture uses the PR's reviewed
// tree against its review base and the other PRs' GitHub changed-file lists.
const cases = [
  [2862, "2776", ["2801"], "exact: engine/src/commands/landing/admission-io.ts"],
  [2892, "2806", ["2849"], "exact: tools/unit_shards.py"],
  [3163, "3037", ["3087"], "exact: engine/src/commands-routing/defer-gate-io.ts"],
  [3416, "3384", ["3366", "3396"], "exact: engine/src/commands-dispatch/dispatch-check.ts"],
  [3432, "3410", ["3404"], "exact: engine/src/rpc-executor.ts"],
  [3453, "3395", ["3408"], "sibling tests: select"],
] as const;

void test("overlap replays the six redesigns using real changed files", async () => {
  for (const [issue, target, others, match] of cases) {
    const snapshot = (number: keyof typeof history) => {
      const { head, paths } = history[number];
      return pull(Number(number), paths, { headSha: head });
    };
    const head = history[target].head;
    const f = fixture([page([snapshot(target), ...others.map(snapshot)], null, head)]);
    assert.equal(await f.run(Number(target), head), 0, `#${issue}`);
    for (const number of others) {
      const line = f.lines.find((entry) => entry.startsWith(`overlap: #${number} `));
      assert.ok(line !== undefined && line.includes(match), `#${issue}: ${f.lines.join("\n")}`);
      if (issue === 3453) assert.doesNotMatch(line, /exact:/u);
    }
  }
});

void test("enqueue wakes the workflow even when the overlap read fails", async () => {
  const calls: string[] = [];
  const lines: string[] = [];
  const github = createGitHub({
    repo: "o/r",
    token: "fake-token",
    retryBudgetMs: 0,
    transport: (url, init) => {
      const { pathname } = new URL(url);
      calls.push(`${init.method} ${pathname}`);
      if (pathname === "/graphql") return Promise.resolve(new Response(null, { status: 403 }));
      if (pathname.endsWith("/pulls/5") && init.method === "GET")
        return Promise.resolve(
          Response.json({
            number: 5,
            title: "Test",
            body: "",
            state: "open",
            draft: false,
            labels: [],
            head: { ref: "feature", sha: HEAD, repo: { full_name: "o/r" } },
            base: { ref: "main", sha: OLD },
          }),
        );
      if (pathname.endsWith("/comments")) return Promise.resolve(Response.json([]));
      if (pathname.endsWith("/check-runs"))
        return Promise.resolve(Response.json({ total_count: 0, check_runs: [] }));
      if (pathname.endsWith("/runs")) return Promise.resolve(Response.json({ workflow_runs: [] }));
      return Promise.resolve(Response.json({}));
    },
  });
  const code = await runCli(["enqueue", "5", "--head", HEAD], {
    env: {},
    github,
    repo: "o/r",
    readState: () => null,
    requiredPrChecks: [],
    out: (line) => void lines.push(line),
    runCheck: () => OLD,
  });
  assert.equal(code, 0);
  const dispatch = calls.indexOf("POST /repos/o/r/actions/workflows/land-queue.yml/dispatches");
  assert.ok(dispatch >= 0 && calls.indexOf("POST /graphql") > dispatch, calls.join("\n"));
  assert.match(lines.join("\n"), /read incomplete/u);
});
