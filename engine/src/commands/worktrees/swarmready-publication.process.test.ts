import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { row, run } from "./swarmready-adapter-fixture.process.test.ts";
import { answers, fakeHost } from "./swarmready-fake.test.ts";

const cli = new URL("../../cli.ts", import.meta.url).pathname;
const verified = "https://github.com/example/project.git";

for (const { name, urls, mode, rewrite } of [
  { name: "single HTTPS origin", urls: [verified], mode: "trusted-remote" },
  { name: "no origin", urls: [], mode: "local-tracking" },
  { name: "local origin", urls: ["../mirror.git"], mode: "local-tracking" },
  {
    name: "HTTPS password",
    urls: ["https://user:secret@github.com/example/project.git"],
    mode: "local-tracking",
  },
  {
    name: "HTTPS token",
    urls: ["https://secret@github.com/example/project.git"],
    mode: "local-tracking",
  },
  {
    name: "SSH userinfo",
    urls: ["ssh://git@github.com/example/project.git"],
    mode: "local-tracking",
  },
  { name: "SCP userinfo", urls: ["git@github.com:example/project.git"], mode: "local-tracking" },
  {
    name: "multiple URLs",
    urls: [verified, "https://example.org/mirror.git"],
    mode: "local-tracking",
  },
  { name: "rewritten origin", urls: [verified], mode: "local-tracking", rewrite: true },
]) {
  void test(`worktree reachability config for ${name}`, (t) => {
    const host = fakeHost(t, answers([]));
    for (const url of urls) host.git("config", "--add", "remote.origin.url", url);
    if (rewrite === true)
      host.git("config", "url.https://example.org/.insteadOf", "https://github.com/");
    const result = spawnSync(process.execPath, [cli, "worktrees", "--assets", host.assets], {
      cwd: host.repo,
      env: host.env,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = host.calls();
    assert.equal(calls.length, 1);
    const call = calls.join("\n");
    assert.ok(call.includes(`--remote-reachability ${mode} `), call);
    if (mode === "trusted-remote")
      assert.ok(call.includes(`--trusted-remote origin=${verified} `), call);
    else
      for (const flag of ["--trusted-remote", "secret", "--branch-publication"])
        assert.equal(call.includes(flag), false, flag);
  });
}

void test("the repository policy opts in to remote reachability and only disposable paths", () => {
  const policy = new URL("../../../../.swarmready/worktree.json", import.meta.url);
  assert.deepEqual(JSON.parse(readFileSync(policy, "utf8")), {
    version: 1,
    branchPublication: "remote-reachable",
    ignored: {
      disposable: [
        "engine/node_modules/*",
        "engine/tooling/cross/node_modules/*",
        "skills/agent-orchestration/scripts/__pycache__/*",
        "tests/__pycache__/*",
        "tools/__pycache__/*",
        "tests/fixtures/npm_bootstrap/__pycache__/*",
        ".venv/*",
        ".ruff_cache/*",
        ".DS_Store",
      ],
    },
  });
});

// Exercise AO's side of the protocol. Swarmready decides each verdict and owns policy validation.
const keeps = {
  "unclassified ignored config, secrets, notes or reports": "unknown-ignored-limit",
  "evidence without an export proof": "evidence-export-proof",
  "ambiguous ignored classification": "ambiguous-ignored",
  "nested repository": "nested-repository",
  "open pull request in this repo": "open-pr",
  "open pull request from a fork": "open-pr",
  "opt-out label": "automatic-retirement-opt-out",
  "incomplete pull request labels": "automatic-retirement-opt-out",
  "unpublished commits or stale tracking ref": "unpublished-head",
  "squash merge without a matching retained head": "unknown-pr",
  "unavailable, stale or incomplete forge": "unknown-pr",
  "rewritten origin or non-GitHub repository": "unknown-pr",
  "default branch": "default-branch",
  "protected branch": "protected-branch",
  "active owner": "active-orchestration-owner",
  "unknown ownership": "unknown-orchestration-owner",
  "active processes": "checkout-process",
  "local edits": "hidden-index-edits",
};

void test("bulk retirement preserves every keep verdict from swarmready", async (t) => {
  const rows = Object.entries(keeps).map(([name, reason]) => row(`/worktrees/${name}`, { reason }));
  const { report, shapes } = await run(t, {}, [rows]);
  assert.deepEqual(report.rows, rows);
  assert.equal(report.retired, 0);
  assert.deepEqual(shapes, ["retire"]);
});

void test("a repository policy error permits no follow-up apply", async (t) => {
  const body = JSON.stringify({
    data: [],
    error: {
      code: "WORKTREE_CONFIG",
      message: "Invalid repository policy",
      nextAction: "Fix .swarmready/worktree.json on the default branch",
    },
  });
  const { report, shapes } = await run(t, {}, [{ status: 1, body }]);
  assert.equal(report.failed, true);
  assert.equal(report.retired, 0);
  assert.equal(report.line?.includes("Fix .swarmready/worktree.json"), true);
  assert.deepEqual(shapes, ["retire"]);
});
