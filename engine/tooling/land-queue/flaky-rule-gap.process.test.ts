import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { checkPush, lintBefore, record } from "./flaky-rule-gap.ts";

function fixture(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), "ao-rule-gap-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  mkdirSync(join(repo, "engine"));
  symlinkSync(join(import.meta.dirname, "../../node_modules"), join(repo, "engine/node_modules"));
  writeFileSync(join(repo, "engine/.gitignore"), "node_modules\n");
  writeFileSync(join(repo, "engine/.oxlintrc.json"), '{"rules":{"no-debugger":"error"}}');
  const file = "engine/driver.test.ts";
  const full = join(repo, file);
  const commit = (body: string) => {
    writeFileSync(full, body);
    git("add", "engine");
    git("-c", "commit.gpgsign=false", "commit", "-qm", "test update");
    return git("rev-parse", "HEAD");
  };
  return { repo, git, file, full, commit };
}

void test("checks the exact push base at the original path and restores the checkout", (t) => {
  const { repo, git, file, full, commit } = fixture(t);
  const before = commit("debugger;\n");
  commit("export {};\n");
  commit("export const fixed = true;\n");
  assert.equal(lintBefore(repo, before, file), false);
  assert.equal(lintBefore(repo, git("rev-parse", "HEAD^"), file), true);
  assert.equal(readFileSync(full, "utf8"), "export const fixed = true;\n");
  assert.equal(git("diff"), "");
});

void test("a type-aware compiler error from renamed production symbols is inconclusive", (t) => {
  const { repo, file, commit } = fixture(t);
  const engine = join(repo, "engine");
  writeFileSync(join(engine, ".oxlintrc.json"), '{"options":{"typeAware":true,"typeCheck":true}}');
  writeFileSync(
    join(engine, "tsconfig.json"),
    '{"compilerOptions":{"types":[]},"include":["*.ts"]}',
  );
  writeFileSync(join(engine, "source.ts"), "export const old = 1;\n");
  const before = commit('import { old } from "./source"; export const value = old;\n');
  writeFileSync(join(engine, "source.ts"), "export const renamed = 1;\n");
  commit('import { renamed } from "./source"; export const value = renamed;\n');
  assert.equal(lintBefore(repo, before, file), undefined);
});

const now = Date.parse("2027-01-01T00:00:00Z");
const marker = "<!-- bisect-both-halves-green:12:1 -->";
const issue = {
  number: 5,
  title: "Flaky test: driver.test.ts",
  state: "open",
  labels: [],
  body: `<!-- flaky-occurrence:10:1:${"a".repeat(64)} -->`,
  created_at: "2026-12-31T23:30:00Z",
  user: { login: "github-actions[bot]" },
};
const apiPath = (url: string) => new URL(url).pathname.replace("/repos/o/r/", "");

void test("records a distinct batch despite a recent recovery, then deduplicates its retry", async (t) => {
  const { repo, file, commit } = fixture(t);
  const base = commit("export {};\n");
  const comments: (typeof issue)[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    const path = apiPath(url);
    if (path === "actions/runs/12")
      return Promise.resolve(
        Response.json({ status: "completed", run_attempt: 1, conclusion: "failure" }),
      );
    if (path === "actions/runs/12/jobs")
      return Promise.resolve(
        Response.json({
          total_count: 1,
          jobs: [{ id: 7, name: "typescript / unit", conclusion: "failure", steps: [] }],
        }),
      );
    if (path === "check-runs/7/annotations")
      return Promise.resolve(Response.json([{ path: file, annotation_level: "failure" }]));
    if (path === "actions/jobs/7/logs") return Promise.resolve(new Response(""));
    if (path === "issues") return Promise.resolve(Response.json([issue]));
    assert.equal(path, "issues/5/comments");
    if (init.method === "POST") {
      const { body } = JSON.parse(typeof init.body === "string" ? init.body : "") as {
        body: string;
      };
      comments.push({ ...issue, body });
    }
    return Promise.resolve(Response.json(comments));
  });
  const pair = { run: "12", attempt: "1", base };
  await record("o/r", "test-token", pair, repo);
  await record("o/r", "test-token", pair, repo);
  assert.equal(comments.length, 1);
  assert.match(comments[0]?.body ?? "", /^<!-- bisect-both-halves-green:12:1 -->/u);
  assert.doesNotMatch(comments[0]?.body ?? "", /same base/u);
});

void test("records log-only test failures from typescript-unit jobs", async (t) => {
  const { repo, commit } = fixture(t);
  const base = commit("export {};\n");
  const comments: (typeof issue)[] = [];
  const fetchedLogs: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    const path = apiPath(url);
    if (path === "actions/runs/13")
      return Promise.resolve(
        Response.json({ status: "completed", run_attempt: 1, conclusion: "failure" }),
      );
    if (path === "actions/runs/13/jobs")
      return Promise.resolve(
        Response.json({
          total_count: 1,
          jobs: [
            {
              id: 9,
              name: "typescript-unit / ts-unit-and-gates",
              conclusion: "failure",
              steps: [{ name: "Run unit tests", conclusion: "failure" }],
            },
          ],
        }),
      );
    if (path === "check-runs/9/annotations") return Promise.resolve(Response.json([]));
    if (path === "actions/jobs/9/logs") {
      fetchedLogs.push(path);
      return Promise.resolve(new Response("test file failed: engine/driver.test.ts\n"));
    }
    if (path === "issues") return Promise.resolve(Response.json([issue]));
    assert.equal(path, "issues/5/comments");
    if (init.method === "POST") {
      const { body } = JSON.parse(typeof init.body === "string" ? init.body : "") as {
        body: string;
      };
      comments.push({ ...issue, body });
    }
    return Promise.resolve(Response.json(comments));
  });
  await record("o/r", "test-token", { run: "13", attempt: "1", base }, repo);
  assert.deepEqual(fetchedLogs, ["actions/jobs/9/logs"]);
  assert.equal(comments.length, 1);
  assert.match(comments[0]?.body ?? "", /^<!-- bisect-both-halves-green:13:1 -->/u);
});

void test("a push promotes a recent rejected batch and leaves a retry idempotent", async (t) => {
  const { repo, commit } = fixture(t);
  const before = commit("export {};\n");
  const after = commit("export const fixed = true;\n");
  const labels = [{ name: "prod-fix" }];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    const path = apiPath(url);
    if (path === "issues") return Promise.resolve(Response.json([{ ...issue, labels }]));
    if (path === "issues/5/comments")
      return Promise.resolve(Response.json([{ ...issue, body: marker }]));
    if (path === "labels/rule-gap" || path === "labels/ready")
      return Promise.resolve(Response.json({}));
    if (path === "issues/5/labels/prod-fix" && init.method === "DELETE") {
      labels.shift();
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    assert.equal(path, "issues/5/labels");
    const body = JSON.parse(typeof init.body === "string" ? init.body : "") as { labels: string[] };
    labels.push(...body.labels.map((name) => ({ name })));
    return Promise.resolve(Response.json(labels));
  });
  await checkPush("o/r", "test-token", before, after, now, repo);
  await checkPush("o/r", "test-token", before, after, now, repo);
  assert.deepEqual(labels, [{ name: "rule-gap" }, { name: "ready" }]);
});

void test("deferLint skips oxlint on prod-fix and unrelated pushes without node_modules", async (t) => {
  const { repo, git, commit } = fixture(t);
  rmSync(join(repo, "engine/node_modules"), { force: true });
  mkdirSync(join(repo, "engine/src"), { recursive: true });
  writeFileSync(join(repo, "engine/src/app.ts"), "export const v = 1;\n");
  const before = commit("export {};\n");
  writeFileSync(join(repo, "engine/src/app.ts"), "export const v = 2;\n");
  git("add", "engine/src/app.ts");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "Fixes #5");
  const after = git("rev-parse", "HEAD");
  const labels: { name: string }[] = [];
  const comments: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    const path = apiPath(url);
    if (path === "issues") return Promise.resolve(Response.json([{ ...issue, state: "closed" }]));
    if (path === "issues/5/comments") {
      if (init.method === "POST") {
        const { body } = JSON.parse(typeof init.body === "string" ? init.body : "") as {
          body: string;
        };
        comments.push(body);
        return Promise.resolve(Response.json({}));
      }
      return Promise.resolve(Response.json([{ ...issue, body: marker }]));
    }
    if (path === "labels/prod-fix") return Promise.resolve(Response.json({}));
    assert.equal(path, "issues/5/labels");
    const body = JSON.parse(typeof init.body === "string" ? init.body : "") as { labels: string[] };
    labels.push(...body.labels.map((name) => ({ name })));
    return Promise.resolve(Response.json(labels));
  });
  const outcome = await checkPush("o/r", "test-token", before, after, now, repo, {
    deferLint: true,
  });
  assert.deepEqual(outcome, { needsLint: false });
  assert.deepEqual(labels, [{ name: "prod-fix" }]);
  assert.equal(comments.length, 1);
  assert.match(comments[0] ?? "", /prod-fix/u);
});

void test("deferLint signals needsLint on a matching test change and pass 2 classifies identically", async (t) => {
  const { repo, commit } = fixture(t);
  rmSync(join(repo, "engine/node_modules"), { force: true });
  const before = commit("debugger;\n");
  const after = commit("export const fixed = true;\n");
  const comments: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    const path = apiPath(url);
    if (path === "issues") return Promise.resolve(Response.json([issue]));
    assert.equal(path, "issues/5/comments");
    if (init.method === "POST") {
      const { body } = JSON.parse(typeof init.body === "string" ? init.body : "") as {
        body: string;
      };
      comments.push(body);
      return Promise.resolve(Response.json({}));
    }
    return Promise.resolve(Response.json([{ ...issue, body: marker }]));
  });
  const pass1 = await checkPush("o/r", "test-token", before, after, now, repo, { deferLint: true });
  assert.deepEqual(pass1, { needsLint: true });
  assert.equal(comments.length, 0);

  symlinkSync(join(import.meta.dirname, "../../node_modules"), join(repo, "engine/node_modules"));
  const pass2 = await checkPush("o/r", "test-token", before, after, now, repo);
  assert.deepEqual(pass2, { needsLint: false });
  assert.equal(comments.length, 1);
  assert.match(comments[0] ?? "", /failed blocking lint/u);
});
