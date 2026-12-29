import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { runCli } from "./cli.ts";
import { createGitHub } from "./github.ts";

const COMMIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function cleanTestEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith("NODE_TEST_")));
}
const OLD = "b".repeat(40);
const pageInfo = { hasNextPage: false, endCursor: null };

function makeRepo(t: { after(fn: () => void): void }) {
  const cwd = mkdtempSync(join(tmpdir(), "land-stale-main-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" }).trim();
  const write = (rel: string, content: string) => {
    const abs = join(cwd, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  return { cwd, git, write, commit };
}

function overlapFixture(cwd: string, headSha: string) {
  const lines: string[] = [];
  const github = createGitHub({
    repo: "o/r",
    token: "fake-token",
    retryBudgetMs: 0,
    transport: () =>
      Promise.resolve(
        Response.json({
          data: {
            repository: {
              pullRequest: { headSha },
              pullRequests: {
                nodes: [
                  {
                    number: 5,
                    state: "OPEN",
                    isFork: false,
                    headSha,
                    baseSha: OLD,
                    headRef: "feature",
                    baseRef: "main",
                    labels: { nodes: [], pageInfo },
                    changedFiles: 1,
                    files: { nodes: [{ path: "x.ts", changeType: "MODIFIED" }], pageInfo },
                  },
                ],
                pageInfo,
              },
            },
          },
        }),
      ),
  });
  return {
    lines,
    run: (pr = 5, head = headSha) =>
      runCli(["overlap", String(pr), "--head", head], {
        env: {},
        github,
        repo: "o/r",
        readState: () => null,
        overlapDir: cwd,
        out: (line) => void lines.push(line),
      }),
  };
}

function enqueueFixture(cwd: string, headSha: string) {
  const calls: string[] = [];
  const lines: string[] = [];
  const github = createGitHub({
    repo: "o/r",
    token: "fake-token",
    retryBudgetMs: 0,
    transport: (url, init) => {
      const { pathname } = new URL(url);
      calls.push(`${init.method} ${pathname}`);
      if (pathname === "/graphql")
        return Promise.resolve(
          Response.json({
            data: {
              repository: {
                pullRequest: { headSha },
                pullRequests: {
                  nodes: [
                    {
                      number: 5,
                      state: "OPEN",
                      isFork: false,
                      headSha,
                      baseSha: OLD,
                      headRef: "feature",
                      baseRef: "main",
                      labels: { nodes: [], pageInfo },
                      changedFiles: 1,
                      files: { nodes: [{ path: "x.ts", changeType: "MODIFIED" }], pageInfo },
                    },
                  ],
                  pageInfo,
                },
              },
            },
          }),
        );
      if (pathname.endsWith("/pulls/5") && init.method === "GET")
        return Promise.resolve(
          Response.json({
            number: 5,
            title: "Test",
            body: "",
            state: "open",
            draft: false,
            labels: [],
            head: { ref: "feature", sha: headSha, repo: { full_name: "o/r" } },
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
  return {
    calls,
    lines,
    run: () =>
      runCli(["enqueue", "5", "--head", headSha], {
        env: {},
        github,
        repo: "o/r",
        readState: () => null,
        requiredPrChecks: [],
        overlapDir: cwd,
        runCheck: () => OLD,
        out: (line) => void lines.push(line),
      }),
  };
}

function branchLines(count: number, tag: string): string {
  return Array.from({ length: count }, (_, i) => `  if (x === ${i}) sum += "${tag}".length;`).join(
    "\n",
  );
}

void test("stale-main advises when origin/main added a test importing a PR impl file (#3782 shape)", async (t) => {
  const r = makeRepo(t);
  r.write("engine/package.json", '{"type":"module"}\n');
  r.write("engine/src/commands/review/review-round-cli.ts", "export const run = () => 1;\n");
  r.commit("base");
  r.git("checkout", "-qb", "feature");
  r.write("engine/src/commands/review/review-round-cli.ts", "export const run = () => 2;\n");
  const head = r.commit("pr edit");
  r.git("checkout", "-q", "main");
  r.write(
    "engine/src/commands/review/foreign-rows-cross-project.process.test.ts",
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { run } from "./review-round-cli.ts";\nvoid test("ok", () => { assert.equal(run(), 2); });\n',
  );
  const mainSha = r.commit("main adds test");
  r.git("update-ref", "refs/remotes/origin/main", mainSha);
  r.git("checkout", "-q", "feature");

  const f = overlapFixture(r.cwd, head);
  assert.equal(await f.run(), 0);
  const stale = f.lines.filter((line) => line.startsWith("stale-main:"));
  assert.equal(stale.length, 1, f.lines.join("\n"));
  const line = stale[0] ?? "";
  assert.ok(line.includes(`origin/main@${mainSha.slice(0, 10)}`), line);
  assert.match(line, /foreign-rows-cross-project\.process\.test\.ts/u);
  assert.match(line, /action: \(wt=\$\(mktemp -d\)/u);
  assert.match(line, new RegExp(mainSha.slice(0, 10), "u"));

  // Actually execute the emitted merged-tree command and verify checkout stays untouched.
  const command = line.split("action: ")[1] ?? "";
  assert.ok(command.length > 0, line);
  const statusBefore = r.git("status", "--short");
  const headBefore = r.git("rev-parse", "HEAD");
  execFileSync("bash", ["-c", command], {
    cwd: r.cwd,
    env: cleanTestEnv(COMMIT_ENV),
    encoding: "utf8",
  });
  assert.equal(r.git("status", "--short"), statusBefore);
  assert.equal(r.git("rev-parse", "HEAD"), headBefore);
  assert.equal(r.git("worktree", "list", "--porcelain").split("\n\n").length, 1);
});

void test("stale-main advises when same-file merge crosses complexity or max-lines (#3815 shape)", async (t) => {
  const r = makeRepo(t);
  const baseBody = [
    "export function evalScope(x: number, a: boolean, b: boolean): number {",
    "  let sum = 0;",
    "  if (a) sum += 1;",
    branchLines(16, "base"),
    "  if (b) sum += 2;",
    "  return sum;",
    "}",
    "",
  ].join("\n");
  r.write("engine/src/commands/review/round-scope.ts", baseBody);
  r.commit("base");

  // Feature adds 1 branch (complexity 20 <= 20 alone).
  r.git("checkout", "-qb", "feature");
  r.write(
    "engine/src/commands/review/round-scope.ts",
    baseBody.replace("  if (a) sum += 1;", "  if (a && x > 0) sum += 1;"),
  );
  const head = r.commit("pr adds branch");

  // Main adds 1 branch on a different line (complexity 20 <= 20 alone; merged = 21 > 20).
  r.git("checkout", "-q", "main");
  r.write(
    "engine/src/commands/review/round-scope.ts",
    baseBody.replace("  if (b) sum += 2;", "  if (b && x < 9) sum += 2;"),
  );
  const mainSha = r.commit("main adds branch");
  r.git("update-ref", "refs/remotes/origin/main", mainSha);
  r.git("checkout", "-q", "feature");

  const f = overlapFixture(r.cwd, head);
  assert.equal(await f.run(), 0);
  const stale = f.lines.filter((line) => line.startsWith("stale-main:"));
  assert.equal(stale.length, 1, f.lines.join("\n"));
  const line = stale[0] ?? "";
  assert.ok(line.includes(`origin/main@${mainSha.slice(0, 10)}`), line);
  assert.match(line, /engine\/src\/commands\/review\/round-scope\.ts/u);
  assert.match(line, /complexity 21\/20/u);
  assert.match(line, /oxlint/u);
});

void test("stale-main advises when same-file merge crosses max-lines from two sub-limit sides", async (t) => {
  const r = makeRepo(t);
  const filler = Array.from({ length: 380 }, (_, i) => `export const v${i} = ${i};`).join("\n");
  r.write("engine/src/commands/landing/node-reviews.ts", `${filler}\n`);
  r.commit("base");

  r.git("checkout", "-qb", "feature");
  const prExtra = Array.from({ length: 12 }, (_, i) => `export const p${i} = ${i};`).join("\n");
  r.write("engine/src/commands/landing/node-reviews.ts", `${prExtra}\n${filler}\n`);
  const head = r.commit("pr grows top");

  r.git("checkout", "-q", "main");
  const mainExtra = Array.from({ length: 12 }, (_, i) => `export const m${i} = ${i};`).join("\n");
  r.write("engine/src/commands/landing/node-reviews.ts", `${filler}\n${mainExtra}\n`);
  const mainSha = r.commit("main grows bottom");
  r.git("update-ref", "refs/remotes/origin/main", mainSha);
  r.git("checkout", "-q", "feature");

  const f = overlapFixture(r.cwd, head);
  assert.equal(await f.run(), 0);
  const stale = f.lines.filter((line) => line.startsWith("stale-main:"));
  assert.equal(stale.length, 1, f.lines.join("\n"));
  assert.match(stale[0] ?? "", /max-lines 404\/400/u);
});

void test("stale-main advises on same-file merge conflict and unrelated changes stay silent", async (t) => {
  const r = makeRepo(t);
  r.write("engine/src/commands/review/impl.ts", "export const x = 1;\n");
  r.write("engine/src/commands/review/other.ts", "export const y = 1;\n");
  r.commit("base");

  r.git("checkout", "-qb", "feature");
  r.write("engine/src/commands/review/impl.ts", "export const x = 2;\n");
  const head = r.commit("pr edits impl");

  // Unrelated test added in the SAME directory does NOT trigger stale-main.
  r.git("checkout", "-q", "main");
  r.write(
    "engine/src/commands/review/unrelated.process.test.ts",
    'import { y } from "./other.ts";\nexport const z = y;\n',
  );
  const cleanMain = r.commit("main adds unrelated test");
  r.git("update-ref", "refs/remotes/origin/main", cleanMain);
  r.git("checkout", "-q", "feature");

  const quiet = overlapFixture(r.cwd, head);
  assert.equal(await quiet.run(), 0);
  assert.deepEqual(
    quiet.lines.filter((line) => line.startsWith("stale-main:")),
    [],
  );

  // Conflicting edit on impl.ts triggers a single conflict advisory.
  r.git("checkout", "-q", "main");
  r.write("engine/src/commands/review/impl.ts", "export const x = 3;\n");
  const conflictMain = r.commit("main conflicts on impl");
  r.git("update-ref", "refs/remotes/origin/main", conflictMain);
  r.git("checkout", "-q", "feature");

  const hit = overlapFixture(r.cwd, head);
  assert.equal(await hit.run(), 0);
  const stale = hit.lines.filter((line) => line.startsWith("stale-main:"));
  assert.equal(stale.length, 1, hit.lines.join("\n"));
  assert.match(stale[0] ?? "", /conflict/u);
  assert.match(stale[0] ?? "", /git merge-tree --write-tree/u);
});

void test("stale-main handles missing origin/main or merge-base without blocking enqueue", async (t) => {
  const r = makeRepo(t);
  r.write("engine/src/a.ts", "export const a = 1;\n");
  const head = r.commit("initial");

  // No origin/main ref at all.
  const missingRef = enqueueFixture(r.cwd, head);
  assert.equal(await missingRef.run(), 0);
  assert.ok(missingRef.calls.includes("POST /repos/o/r/issues/5/labels"));
  assert.equal(missingRef.lines.filter((l) => l.startsWith("stale-main:")).length, 1);
  assert.match(missingRef.lines.join("\n"), /stale-main: unavailable/u);

  // Unrelated origin/main history (no merge-base).
  r.git("checkout", "--orphan", "other-main");
  r.write("engine/src/b.ts", "export const b = 1;\n");
  const orphan = r.commit("orphan main");
  r.git("update-ref", "refs/remotes/origin/main", orphan);
  r.git("checkout", "-q", "main");

  const noBase = enqueueFixture(r.cwd, head);
  assert.equal(await noBase.run(), 0);
  assert.ok(noBase.calls.includes("POST /repos/o/r/issues/5/labels"));
  assert.equal(noBase.lines.filter((l) => l.startsWith("stale-main:")).length, 1);
  assert.match(noBase.lines.join("\n"), /stale-main: unavailable/u);

  // Advisory fires during enqueue: still exits 0 and applies label.
  r.git("update-ref", "refs/remotes/origin/main", head);
  r.git("checkout", "-qb", "feature");
  r.write("engine/src/a.ts", "export const a = 2;\n");
  const featHead = r.commit("feat");
  r.git("checkout", "-q", "main");
  r.write("engine/src/a.test.ts", 'export const t = "direct";\n');
  const mainWithTest = r.commit("main direct test");
  r.git("update-ref", "refs/remotes/origin/main", mainWithTest);
  r.git("checkout", "-q", "feature");

  const fired = enqueueFixture(r.cwd, featHead);
  assert.equal(await fired.run(), 0);
  assert.ok(fired.calls.includes("POST /repos/o/r/issues/5/labels"));
  const stale = fired.lines.filter((l) => l.startsWith("stale-main:"));
  assert.equal(stale.length, 1, fired.lines.join("\n"));
  assert.match(stale[0] ?? "", /a\.test\.ts/u);
});
