import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { buildHost, tree } from "../../slice-router/host-shape/tree.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const oracle = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;

function fixture(t: test.TestContext) {
  const box = mkdtempSync(join(tmpdir(), "ao brief's checkout-"));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const cwd = join(box, "orchard");
  const env = {
    HOME: join(box, "home"),
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
  };
  const { base, head } = buildHost(box, "2026-12-01T00:00:00+00:00", env.PATH);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "maintenance.auto=0", "-c", "gc.auto=0", ...args], { cwd, env });
  const args = ["--brief", "--ref", "item-7", "--repo-dir", "."];
  return { box, cwd, env, git, args, base, head };
}

function assertBriefParity(f: ReturnType<typeof fixture>, args: string[], code: number) {
  const before = tree(f.box);
  const expected = spawnSync("python3", [oracle, "review-round", ...args], {
    cwd: f.cwd,
    env: f.env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(expected.status, code, expected.stderr);
  assert.deepEqual(tree(f.box), before);
  assert.deepEqual(runReviewRoundCommand(args, { ...f, env: { ...f.env, AO_ALLOW_PYTHON: "0" } }), {
    status: "handled",
    exitCode: expected.status,
    stdout: expected.stdout,
    stderr: expected.stderr,
  });
  assert.deepEqual(tree(f.box), before);
  return expected.stdout;
}

void test("brief uses the committed target option, resolves HEAD, and writes nothing", (t) => {
  const f = fixture(t);
  const policy = ".agents/orchestration.md";
  writeFileSync(join(f.cwd, policy), '- Review-options: {"reviewer_runs_ci_suites":true}\n');
  f.git("add", policy);
  f.git("commit", "-qm", "target asks for suite reruns");
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  f.git("commit", "--allow-empty", "-qm", "reviewed head");
  writeFileSync(join(f.cwd, policy), '- Review-options: {"reviewer_runs_ci_suites":false}\n');
  assert.ok(assertBriefParity(f, f.args, 0).split("\n").includes("reviewer_runs_ci_suites: true"));
});

void test("brief with a commit range prints the recording action and writes nothing", (t) => {
  const f = fixture(t);
  const args = [...f.args, "--base", f.base, "--head", f.head];
  assert.ok(
    assertBriefParity(f, args, 1).startsWith("action: --brief cannot record a review for item-7;"),
  );
});

void test("brief with a tree head and a commit base prints the candidate diff command", (t) => {
  const f = fixture(t);
  const head = f.git("rev-parse", "HEAD^{tree}").toString().trim();
  const args = [
    "--brief",
    "--ref",
    "item-7",
    "--repo-dir",
    f.cwd,
    "--base",
    f.base,
    "--head",
    head,
  ];
  const lines = assertBriefParity(f, args, 0).split("\n");
  const diff = lines.find((line) => line.startsWith("candidate review: git -C "));
  assert.equal(diff?.includes(` --no-replace-objects diff ${f.base} ${head} `), true);
});

void test("brief diagnoses missing heads and candidate bases without writing", (t) => {
  const f = fixture(t);
  const treeHead = f.git("rev-parse", "HEAD^{tree}").toString().trim().toUpperCase();
  for (const head of [
    "missing",
    "f".repeat(40),
    f.git("rev-parse", "HEAD:.agents/orchestration.md").toString().trim(),
  ])
    assertBriefParity(f, [...f.args, "--head", head], 1);
  for (const base of [[], ["--base", "HEAD"], ["--base", "f".repeat(40)]])
    assertBriefParity(f, [...f.args, "--head", treeHead, ...base], 1);
  assertBriefParity(f, [...f.args, "--head", "", "--base", ""], 0);
});

void test("brief reports an unresolved base without writing anything", (t) => {
  const f = fixture(t);
  assertBriefParity(f, [...f.args, "--base", "missing", "--head", f.head], 1);
});

void test("brief consults an untracked remote HEAD and leaves the host intact", (t) => {
  const f = fixture(t);
  f.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  f.git("remote", "set-url", "origin", join(f.box, "orchard.git"));
  assertBriefParity(f, [...f.args, "--head", f.head], 0);
});

for (const field of [
  'Review-options: {"max_rounds":"invalid"}',
  "Skill-version: >=999.0.0",
  "Skill-version: broken",
]) {
  void test("brief reads the target diagnostic for " + field, (t) => {
    const f = fixture(t);
    const policy = ".agents/orchestration.md";
    writeFileSync(join(f.cwd, policy), "- " + field + "\n");
    f.git("add", policy);
    f.git("commit", "-qm", "target policy");
    f.git("update-ref", "refs/remotes/origin/main", "HEAD");
    f.git("commit", "--allow-empty", "-qm", "reviewed head");
    writeFileSync(join(f.cwd, policy), "- Repo-name: orchard\n");
    assertBriefParity(
      f,
      [...f.args, "--ledger", join(f.box, "missing", "ledger.jsonl")],
      field.startsWith("Skill") ? 3 : 0,
    );
  });
}
