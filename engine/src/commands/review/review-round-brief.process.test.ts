import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildHost, tree } from "../../slice-router/host-shape/tree.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const oracle = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;

function fixture(t: test.TestContext) {
  const box = mkdtempSync(join(tmpdir(), "ao-round-brief-"));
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
  const { head } = buildHost(box, "2026-12-01T00:00:00+00:00", env.PATH);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env });
  const args = ["--brief", "--ref", "item-7", "--repo-dir", "."];
  return { box, cwd, env, git, args, head };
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
  const before = tree(f.box);
  const expected = spawnSync("python3", [oracle, "review-round", ...f.args], {
    cwd: f.cwd,
    env: f.env,
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(expected.status, 0, expected.stderr);
  assert.ok(expected.stdout.split("\n").includes("reviewer_runs_ci_suites: true"));
  assert.deepEqual(tree(f.box), before);
  assert.deepEqual(runReviewRoundCommand(f.args, f), {
    status: "handled",
    exitCode: expected.status,
    stdout: expected.stdout,
    stderr: expected.stderr,
  });
  assert.deepEqual(tree(f.box), before);
});

void test("brief defers before consulting an untracked remote HEAD and leaves the host intact", (t) => {
  const f = fixture(t);
  f.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  const before = tree(f.box);
  assert.deepEqual(runReviewRoundCommand([...f.args, "--head", f.head], f), {
    status: "defer",
    reason: "target tip requires network or unported policy",
  });
  assert.deepEqual(tree(f.box), before);
});
