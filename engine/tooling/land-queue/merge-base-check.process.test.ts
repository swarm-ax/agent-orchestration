import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runCli, type CliDeps } from "./cli.ts";
import { createGitHub } from "./github.ts";
import { checkUniqueMergeBase } from "./merge-base-check.ts";
import { restStubs } from "./wait-fixture.ts";

const NAMES = ["validate", "typescript", "Native engine (ubuntu-22.04)"];
const PARENT_GIT_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"] as const;

function hermeticEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    TMPDIR: process.env["TMPDIR"],
    LANG: process.env["LANG"],
    LC_ALL: process.env["LC_ALL"],
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.org",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.org",
  };
  for (const key of PARENT_GIT_VARS) delete env[key];
  return env;
}

function isolatedCliEnv(t: TestContext): NodeJS.ProcessEnv {
  const sandbox = tempDir(t, "ao-mb-env-");
  const sub = (name: string) => {
    const dir = join(sandbox, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  return {
    ...hermeticEnv(),
    HOME: sub("home"),
    XDG_STATE_HOME: sub("state"),
    XDG_CONFIG_HOME: sub("config"),
    XDG_DATA_HOME: sub("data"),
    XDG_CACHE_HOME: sub("cache"),
  };
}

function shGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], {
    cwd,
    encoding: "utf8",
    env: hermeticEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function sh(cwd: string, command: string): string {
  return execFileSync("bash", ["-euo", "pipefail", "-c", command], {
    cwd,
    encoding: "utf8",
    env: hermeticEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function commitFile(repo: string, file: string, content: string, message: string): string {
  writeFileSync(join(repo, file), content);
  shGit(repo, ["add", file]);
  shGit(repo, ["commit", "-qm", message]);
  return shGit(repo, ["rev-parse", "HEAD"]);
}

/**
 * Build a bare origin + cloned worktree with a genuine criss-cross merge graph:
 *
 *   root -> A (main)  \ / -> M (origin/main has parents A, B)
 *           B (feat)  / \ -> H (HEAD has parents B, A)
 *
 * `git merge-base --all origin/main HEAD` returns BOTH {A, B}.
 */
function setupCrissCross(t: TestContext, baseBranch = "main") {
  const rootDir = tempDir(t, "ao-mb-");
  const origin = join(rootDir, "origin.git");
  const work = join(rootDir, "work");
  mkdirSync(origin);
  shGit(origin, ["init", "--bare", "-q", `-b`, baseBranch]);
  shGit(rootDir, ["clone", "-q", origin, work]);
  shGit(work, ["checkout", "-qb", baseBranch]);
  const rootSha = commitFile(work, "root.txt", "root\n", "root");
  const shaA = commitFile(work, "a.txt", "a\n", "commit A");
  shGit(work, ["checkout", "-qb", "pr-branch", rootSha]);
  const shaB = commitFile(work, "b.txt", "b\n", "commit B");

  // Advance base branch by merging B into A -> M
  shGit(work, ["checkout", "-q", baseBranch]);
  shGit(work, ["merge", "--no-ff", "--no-edit", shaB, "-m", "merge B into base"]);
  const baseSha = shGit(work, ["rev-parse", "HEAD"]);
  shGit(work, ["push", "-q", "origin", baseBranch]);

  // On PR branch, merge A into B -> H (criss-cross!)
  shGit(work, ["checkout", "-q", "pr-branch"]);
  shGit(work, ["merge", "--no-ff", "--no-edit", shaA, "-m", "merge A into pr"]);
  const headSha = shGit(work, ["rev-parse", "HEAD"]);
  shGit(work, ["push", "-qu", "origin", "pr-branch"]);

  const bases = shGit(work, ["merge-base", "--all", `origin/${baseBranch}`, headSha])
    .split("\n")
    .filter(Boolean);
  assert.equal(bases.length, 2, `expected 2 criss-cross merge bases, got: ${bases.join(", ")}`);
  assert.ok(bases.includes(shaA) && bases.includes(shaB));

  return { origin, work, rootSha, shaA, shaB, baseSha, headSha, baseBranch };
}

function forge(
  t: TestContext,
  opts: {
    prNumber?: number;
    baseRef: string;
    baseSha: string;
    headSha: string;
    runCheck?: CliDeps["runCheck"];
    labels?: string[];
    extraPulls?: Record<string, unknown>[];
  },
) {
  const number = opts.prNumber ?? 3829;
  const writes: string[] = [];
  const lines: string[] = [];
  const checks = NAMES.map((name, index) => ({
    id: index + 1,
    name,
    head_sha: opts.headSha,
    status: "completed",
    conclusion: "success",
    completed_at: "2026-01-01T00:00:00Z",
    html_url: `https://github.com/o/r/actions/runs/${index + 1}/job/1`,
  }));
  const found = {
    number,
    title: "test pr",
    body: null,
    state: "open",
    draft: false,
    head: { sha: opts.headSha, ref: "pr-branch", repo: { full_name: "o/r" } },
    base: { ref: opts.baseRef, sha: opts.baseSha },
    labels: (opts.labels ?? []).map((name) => ({ name })),
  };
  const github = createGitHub({
    repo: "o/r",
    token: "test-token",
    retryBudgetMs: 0,
    transport: (url, init) => {
      const { pathname, search } = new URL(url);
      const path = pathname.replace("/repos/o/r/", "") + search;
      if (init.method !== "GET") {
        writes.push(`${init.method} ${path}`);
        return Promise.resolve(Response.json({}));
      }
      if (path.startsWith("commits/")) {
        return Promise.resolve(Response.json({ total_count: checks.length, check_runs: checks }));
      }
      if (path.startsWith("actions/")) {
        return Promise.resolve(Response.json({ workflow_runs: [] }));
      }
      if (path.startsWith("pulls?")) {
        return Promise.resolve(Response.json([found, ...(opts.extraPulls ?? [])]));
      }
      return Promise.resolve(Response.json(path.includes("/comments") ? [] : found));
    },
  });
  const deps: CliDeps = {
    env: isolatedCliEnv(t),
    runCheck: opts.runCheck ?? ((bin) => (bin === "git" ? opts.baseSha : "")),
    github: { ...github, overlapPulls: restStubs.overlapPulls },
    readState: () => null,
    repo: "o/r",
    out: (line) => void lines.push(line),
    sleep: () => Promise.resolve(),
    now: () => 0,
  };
  const run = (...extra: string[]) =>
    runCli(["enqueue", String(number), "--head", opts.headSha, ...extra], deps);
  return { run, writes, lines };
}

void test("criss-cross history refuses enqueue before labeling, and printed fix collapses merge-base to 1 SHA", async (t) => {
  const fx = setupCrissCross(t, "main");
  const f = forge(t, { baseRef: "main", baseSha: fx.baseSha, headSha: fx.headSha });
  const code = await f.run("--repo-dir", fx.work);

  assert.equal(code, 1);
  assert.deepEqual(f.writes, [], "must not mutate GitHub status, body, or labels on refusal");
  const text = f.lines.join("\n");
  assert.match(text, /#3829/u);
  assert.match(text, /origin\/main/u);
  assert.match(text, new RegExp(fx.headSha.slice(0, 12), "u"));
  assert.match(text, new RegExp(fx.shaA.slice(0, 12), "u"));
  assert.match(text, new RegExp(fx.shaB.slice(0, 12), "u"));

  const nextLine = f.lines.find((line) => line.startsWith("next: "));
  assert.ok(nextLine !== undefined, `expected a 'next: ' fix command line, got:\n${text}`);
  assert.ok(!nextLine.includes("&& git push"), `must not chain force-push: ${nextLine}`);
  assert.match(nextLine, /git fetch origin main && git rebase origin\/main/u);
  assert.match(nextLine, /git diff origin\/main/u);
  assert.match(nextLine, /git push --force-with-lease/u);

  // Running the rebase step collapses merge-base --all to a single unique SHA.
  sh(fx.work, "git fetch origin main && git rebase origin/main");
  const newHead = shGit(fx.work, ["rev-parse", "HEAD"]);
  const afterBases = shGit(fx.work, ["merge-base", "--all", fx.baseSha, newHead])
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(afterBases, [fx.baseSha]);

  const ok = forge(t, { baseRef: "main", baseSha: fx.baseSha, headSha: newHead });
  assert.equal(await ok.run("--repo-dir", fx.work), 0);
  assert.ok(ok.writes.some((w) => w.startsWith("POST issues/3829/labels")));
});

void test("criss-cross check also runs for --urgent and refuses without adding land-urgent", async (t) => {
  const fx = setupCrissCross(t, "main");
  const f = forge(t, { baseRef: "main", baseSha: fx.baseSha, headSha: fx.headSha });
  assert.equal(await f.run("--urgent", "--repo-dir", fx.work), 1);
  assert.deepEqual(f.writes, []);
});

void test("stacked PR base branch (baseRef != main) detects criss-cross and prints stacked fix command", async (t) => {
  const fx = setupCrissCross(t, "feat/stack-3806");
  const ancestor = {
    number: 3806,
    title: "ancestor",
    body: null,
    state: "open",
    draft: false,
    head: { sha: fx.baseSha, ref: "feat/stack-3806", repo: { full_name: "o/r" } },
    base: { ref: "main", sha: fx.rootSha },
    labels: [],
  };
  const f = forge(t, {
    baseRef: "feat/stack-3806",
    baseSha: fx.baseSha,
    headSha: fx.headSha,
    extraPulls: [ancestor],
  });
  const code = await f.run("--repo-dir", fx.work);

  assert.equal(code, 1);
  assert.deepEqual(f.writes, []);
  const nextLine = f.lines.find((line) => line.startsWith("next: "));
  assert.ok(nextLine !== undefined);
  assert.ok(!nextLine.includes("&& git push"), `must not chain force-push: ${nextLine}`);
  assert.match(
    nextLine,
    /git fetch origin feat\/stack-3806 && git rebase origin\/feat\/stack-3806/u,
  );
  assert.match(nextLine, /git diff origin\/feat\/stack-3806/u);
  sh(fx.work, "git fetch origin feat/stack-3806 && git rebase origin/feat/stack-3806");
  const newHead = shGit(fx.work, ["rev-parse", "HEAD"]);
  const afterBases = shGit(fx.work, ["merge-base", "--all", fx.baseSha, newHead])
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(afterBases, [fx.baseSha]);
});

void test("F1: stale local origin/<base> does not cause a false pass or false refusal", async (t) => {
  // (a) Local origin/main is stale (rootSha -> 1 merge base), but pull.baseSha is fx.baseSha (2 merge bases) -> REFUSE.
  const fx = setupCrissCross(t, "main");
  shGit(fx.work, ["update-ref", "refs/remotes/origin/main", fx.rootSha]);
  const falsePass = forge(t, { baseRef: "main", baseSha: fx.baseSha, headSha: fx.headSha });
  assert.equal(await falsePass.run("--repo-dir", fx.work), 1);
  assert.deepEqual(falsePass.writes, []);

  // (b) Local origin/main has criss-cross (2 merge bases), but pull.baseSha is fx.rootSha (1 merge base) -> PASS.
  shGit(fx.work, ["update-ref", "refs/remotes/origin/main", fx.baseSha]);
  const falseRefusal = forge(t, { baseRef: "main", baseSha: fx.rootSha, headSha: fx.headSha });
  assert.equal(await falseRefusal.run("--repo-dir", fx.work), 0);
  assert.ok(falseRefusal.writes.some((w) => w.startsWith("POST issues/3829/labels")));

  // (c) pull.baseSha missing locally -> SKIP with 1-line warning (no false refusal).
  const missingBase = checkUniqueMergeBase(
    fx.work,
    { number: 3829, baseRef: "main", baseSha: "d".repeat(40), headSha: fx.headSha },
    hermeticEnv(),
  );
  assert.equal(missingBase.status, "skipped");
  assert.match(missingBase.reason, /git fetch/u);
});

void test("F2: shallow clone skips inconclusive 0-merge-base result instead of refusing", async (t) => {
  const dir = tempDir(t, "ao-mb-shallow-");
  const origin = join(dir, "origin.git");
  const full = join(dir, "full");
  const shallow = join(dir, "shallow");
  mkdirSync(origin);
  shGit(origin, ["init", "--bare", "-q", "-b", "main"]);
  shGit(dir, ["clone", "-q", origin, full]);
  shGit(full, ["checkout", "-qb", "main"]);
  commitFile(full, "r.txt", "r\n", "root");
  commitFile(full, "m1.txt", "m1\n", "m1");
  const baseSha = commitFile(full, "m2.txt", "m2\n", "m2");
  shGit(full, ["push", "-q", "origin", "main"]);
  shGit(full, ["checkout", "-qb", "feature", "HEAD~2"]);
  commitFile(full, "f1.txt", "f1\n", "f1");
  const headSha = commitFile(full, "f2.txt", "f2\n", "f2");
  shGit(full, ["push", "-q", "origin", "feature"]);

  shGit(dir, ["clone", "-q", "--depth=1", "--no-single-branch", `file://${origin}`, shallow]);
  assert.equal(shGit(shallow, ["rev-parse", "--is-shallow-repository"]), "true");

  const res = checkUniqueMergeBase(
    shallow,
    { number: 12, baseRef: "main", baseSha, headSha },
    hermeticEnv(),
  );
  assert.equal(res.status, "skipped");
  assert.match(res.reason, /shallow/u);

  const f = forge(t, { prNumber: 12, baseRef: "main", baseSha, headSha });
  assert.equal(await f.run("--repo-dir", shallow), 0);
  assert.ok(f.writes.some((w) => w.startsWith("POST issues/12/labels")));
});

void test("F4: shallow depth=2 clone with 2 visible bases (1 in full history) skips instead of falsely refusing", async (t) => {
  const dir = tempDir(t, "ao-mb-f4-");
  const origin = join(dir, "origin.git");
  const full = join(dir, "full");
  const shallow = join(dir, "shallow");
  mkdirSync(origin);
  shGit(origin, ["init", "--bare", "-q", "-b", "main"]);
  shGit(dir, ["clone", "-q", origin, full]);
  shGit(full, ["checkout", "-qb", "main"]);
  const root = commitFile(full, "r.txt", "r\n", "root");
  const u = commitFile(full, "u.txt", "u\n", "U");
  shGit(full, ["checkout", "-qb", "vb", root]);
  const v = commitFile(full, "v.txt", "v\n", "V");
  shGit(full, ["checkout", "-qb", "wb", u]);
  shGit(full, ["merge", "--no-ff", "--no-edit", v, "-m", "W"]);
  const w = shGit(full, ["rev-parse", "HEAD"]);
  shGit(full, ["checkout", "-qb", "h1", u]);
  shGit(full, ["merge", "--no-ff", "--no-edit", v, "-m", "P2_base"]);
  const p2Base = shGit(full, ["rev-parse", "HEAD"]);
  shGit(full, ["checkout", "-qb", "h2", u]);
  shGit(full, ["merge", "--no-ff", "--no-edit", v, "-m", "P2_head"]);
  const p2Head = shGit(full, ["rev-parse", "HEAD"]);
  shGit(full, ["checkout", "-q", "main"]);
  shGit(full, ["reset", "--hard", "-q", w]);
  commitFile(full, "q.txt", "q\n", "Q");
  shGit(full, ["merge", "--no-ff", "--no-edit", p2Base, "-m", "base"]);
  const baseSha = shGit(full, ["rev-parse", "HEAD"]);
  shGit(full, ["checkout", "-qb", "pr", w]);
  commitFile(full, "pr.txt", "pr\n", "R");
  shGit(full, ["merge", "--no-ff", "--no-edit", p2Head, "-m", "head"]);
  const headSha = shGit(full, ["rev-parse", "HEAD"]);
  shGit(full, ["push", "-q", "origin", "main", "pr", "h1", "h2"]);

  assert.deepEqual(shGit(full, ["merge-base", "--all", baseSha, headSha]).split("\n"), [w]);
  shGit(dir, ["clone", "-q", "--depth=2", "--no-single-branch", `file://${origin}`, shallow]);
  assert.equal(shGit(shallow, ["rev-parse", "--is-shallow-repository"]), "true");
  assert.equal(shGit(shallow, ["merge-base", "--all", baseSha, headSha]).split("\n").length, 2);

  const res = checkUniqueMergeBase(
    shallow,
    { number: 44, baseRef: "main", baseSha, headSha },
    hermeticEnv(),
  );
  assert.equal(res.status, "skipped");
  assert.match(res.reason, /--unshallow/u);

  const f = forge(t, { prNumber: 44, baseRef: "main", baseSha, headSha });
  assert.equal(await f.run("--repo-dir", shallow), 0);
  assert.ok(f.writes.some((entry) => entry.startsWith("POST issues/44/labels")));
});

void test("F5: shallow depth=2 clone of criss-cross with 1 visible base skips with --unshallow warning instead of silent ok", (t) => {
  const dir = tempDir(t, "ao-mb-f5-");
  const origin = join(dir, "origin.git");
  const full = join(dir, "full");
  const shallow = join(dir, "shallow");
  mkdirSync(origin);
  shGit(origin, ["init", "--bare", "-q", "-b", "main"]);
  shGit(dir, ["clone", "-q", origin, full]);
  shGit(full, ["checkout", "-qb", "main"]);
  const root = commitFile(full, "r.txt", "r\n", "root");
  const a = commitFile(full, "a.txt", "a\n", "A");
  commitFile(full, "a1.txt", "a1\n", "A1");
  shGit(full, ["checkout", "-qb", "feat", root]);
  commitFile(full, "b.txt", "b\n", "B");
  const b1 = commitFile(full, "b1.txt", "b1\n", "B1");
  shGit(full, ["checkout", "-q", "main"]);
  shGit(full, ["merge", "--no-ff", "--no-edit", b1, "-m", "M_main"]);
  const baseSha = shGit(full, ["rev-parse", "HEAD"]);
  shGit(full, ["checkout", "-qb", "pr", b1]);
  shGit(full, ["merge", "--no-ff", "--no-edit", a, "-m", "M_pr"]);
  const headSha = shGit(full, ["rev-parse", "HEAD"]);
  shGit(full, ["push", "-q", "origin", "main", "pr"]);

  assert.equal(shGit(full, ["merge-base", "--all", baseSha, headSha]).split("\n").length, 2);
  shGit(dir, ["clone", "-q", "--depth=2", "--no-single-branch", `file://${origin}`, shallow]);
  assert.equal(shGit(shallow, ["rev-parse", "--is-shallow-repository"]), "true");
  assert.deepEqual(shGit(shallow, ["merge-base", "--all", baseSha, headSha]).split("\n"), [b1]);

  const res = checkUniqueMergeBase(
    shallow,
    { number: 45, baseRef: "main", baseSha, headSha },
    hermeticEnv(),
  );
  assert.equal(res.status, "skipped");
  assert.match(res.reason, /--unshallow/u);
});

void test("normal single merge base passes silently", (t) => {
  const dir = tempDir(t, "ao-mb-ok-");
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  mkdirSync(origin);
  shGit(origin, ["init", "--bare", "-q", "-b", "main"]);
  shGit(dir, ["clone", "-q", origin, work]);
  shGit(work, ["checkout", "-qb", "main"]);
  const baseSha = commitFile(work, "a.txt", "a\n", "base");
  shGit(work, ["push", "-q", "origin", "main"]);
  shGit(work, ["checkout", "-qb", "feature"]);
  const headSha = commitFile(work, "b.txt", "b\n", "feature");

  const res = checkUniqueMergeBase(
    work,
    { number: 1, baseRef: "main", baseSha, headSha },
    hermeticEnv(),
  );
  assert.deepEqual(res, { status: "ok", base: baseSha, baseRef: "main" });
});

void test("missing local commit or non-repo skips cleanly without refusing", (t) => {
  const nonRepo = tempDir(t, "ao-mb-none-");
  assert.equal(
    checkUniqueMergeBase(
      nonRepo,
      { number: 1, baseRef: "main", baseSha: "b".repeat(40), headSha: "a".repeat(40) },
      hermeticEnv(),
    ).status,
    "skipped",
  );

  const repo = tempDir(t, "ao-mb-miss-");
  shGit(repo, ["init", "-q", "-b", "main"]);
  const baseSha = commitFile(repo, "a.txt", "a\n", "base");
  const res = checkUniqueMergeBase(
    repo,
    { number: 2, baseRef: "main", baseSha, headSha: "f".repeat(40) },
    hermeticEnv(),
  );
  assert.equal(res.status, "skipped");
  assert.match(res.reason, /not available locally/u);
});

void test("unrelated histories (0 merge bases) refuse cleanly before labeling", async (t) => {
  const dir = tempDir(t, "ao-mb-unrel-");
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  mkdirSync(origin);
  shGit(origin, ["init", "--bare", "-q", "-b", "main"]);
  shGit(dir, ["clone", "-q", origin, work]);
  shGit(work, ["checkout", "-qb", "main"]);
  const baseSha = commitFile(work, "main.txt", "m\n", "main");
  shGit(work, ["push", "-q", "origin", "main"]);
  shGit(work, ["checkout", "--orphan", "orphan-branch"]);
  shGit(work, ["rm", "-rfq", "."]);
  const headSha = commitFile(work, "orphan.txt", "o\n", "orphan");

  const f = forge(t, { baseRef: "main", baseSha, headSha });
  assert.equal(await f.run("--repo-dir", work), 1);
  assert.deepEqual(f.writes, []);
  assert.match(f.lines.join("\n"), /unrelated histories/u);
});

void test("partial clone never triggers an implicit network fetch", (t) => {
  const dir = tempDir(t, "ao-mb-partial-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  shGit(repo, ["init", "-q", "-b", "main"]);
  const baseSha = commitFile(repo, "a.txt", "a\n", "base");
  // Configure a bogus promisor remote; any implicit fetch would fail or hang.
  shGit(repo, ["remote", "add", "origin", "file:///nonexistent/promisor.git"]);
  shGit(repo, ["config", "remote.origin.promisor", "true"]);
  shGit(repo, ["config", "remote.origin.partialclonefilter", "blob:none"]);

  const missingHead = "c".repeat(40);
  const res = checkUniqueMergeBase(
    repo,
    { number: 9, baseRef: "main", baseSha, headSha: missingHead },
    hermeticEnv(),
  );
  assert.equal(res.status, "skipped");
});

void test("test harness never writes to parent HOME/XDG_STATE_HOME queue-watch state", async (t) => {
  const decoyRoot = tempDir(t, "ao-mb-decoy-");
  const decoyHome = join(decoyRoot, "home");
  const decoyState = join(decoyRoot, "state");
  const decoyWatchDir = join(decoyState, "agent-orchestration", "queue-watch");
  mkdirSync(decoyHome, { recursive: true });
  mkdirSync(decoyWatchDir, { recursive: true });
  writeFileSync(join(decoyWatchDir, "enabled"), "");

  const prev = {
    HOME: process.env["HOME"],
    XDG_STATE_HOME: process.env["XDG_STATE_HOME"],
    T3CODE_THREAD_ID: process.env["T3CODE_THREAD_ID"],
  };
  process.env["HOME"] = decoyHome;
  process.env["XDG_STATE_HOME"] = decoyState;
  process.env["T3CODE_THREAD_ID"] = "decoy-thread-id";
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const dir = tempDir(t, "ao-mb-iso-");
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  mkdirSync(origin);
  shGit(origin, ["init", "--bare", "-q", "-b", "main"]);
  shGit(dir, ["clone", "-q", origin, work]);
  shGit(work, ["checkout", "-qb", "main"]);
  const baseSha = commitFile(work, "a.txt", "a\n", "base");
  shGit(work, ["push", "-q", "origin", "main"]);
  shGit(work, ["checkout", "-qb", "feature"]);
  const headSha = commitFile(work, "b.txt", "b\n", "feature");

  const f = forge(t, { prNumber: 77, baseRef: "main", baseSha, headSha });
  assert.equal(await f.run("--repo-dir", work), 0);
  assert.ok(f.writes.some((w) => w.startsWith("POST issues/77/labels")));

  assert.deepEqual(readdirSync(decoyWatchDir), ["enabled"]);
  assert.equal(existsSync(join(decoyWatchDir, "watches")), false);
  assert.deepEqual(readdirSync(decoyHome), []);
});
