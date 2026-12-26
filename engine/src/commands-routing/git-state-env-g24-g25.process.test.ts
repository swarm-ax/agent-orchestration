import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { shorthandScope } from "../commands-dispatch/shorthand-scope.ts";
import { gitAnswer } from "../commands-ledger/checkout.ts";
import { historyAssets } from "../commands/ledger/history-assets.ts";
import { git as logRepoGit } from "../commands/ledger/log-repo.ts";
import { runUsage } from "../commands/ops/usage.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");

const BENIGN_ENV: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_NAME: "a",
  GIT_COMMITTER_EMAIL: "a@b",
  GIT_PS1_SHOWDIRTYSTATE: "1",
  GIT_EDITOR: "true",
  GIT_PAGER: "cat",
  GIT_LFS_SKIP_SMUDGE: "1",
};

const DROPPED_STATE_SAMPLES: readonly [string, string][] = [
  ["GIT_COMMON_DIR", "/no-such-common"],
  ["GIT_CONFIG", "/no-such-config"],
  ["GIT_DISCOVERY_ACROSS_FILESYSTEM", "1"],
  ["GIT_OBJECT_DIRECTORY", "/no-such-objects"],
  ["GIT_NO_REPLACE_OBJECTS", "1"],
  ["GIT_INDEX_FILE", "/no-such-index"],
  ["GIT_GRAFT_FILE", "/no-such-grafts"],
];

function sandbox(t: TestContext) {
  const home = realpathSync.native(mkdtempSync("/tmp/ao-j2d-git-env-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const repo = join(home, "demo-repo");
  const init = spawnSync("git", ["init", "-q", "-b", "main", repo], {
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(init.status, 0, init.stderr);
  const remote = spawnSync(
    "git",
    ["remote", "add", "origin", "https://github.com/example/demo-repo.git"],
    { cwd: repo, env: baseEnv, encoding: "utf8" },
  );
  assert.equal(remote.status, 0, remote.stderr);
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, "providers: []\n", "utf8");
  mkdirSync(join(home, "plans"), { recursive: true });
  return { home, baseEnv, repo, assetsPath };
}

void test("G24: log-repo, checkout, history-assets, shorthand-scope, and usage admit benign and kept state GIT_* vars and defer on dropped ones", (t) => {
  const { home, baseEnv, repo, assetsPath } = sandbox(t);
  const keptEnv = {
    ...baseEnv,
    ...BENIGN_ENV,
    GIT_DIR: join(repo, ".git"),
    GIT_WORK_TREE: repo,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CEILING_DIRECTORIES: home,
  };

  // 1. log-repo.ts
  const top = logRepoGit({ cwd: repo, env: keptEnv }, ["rev-parse", "--show-toplevel"]);
  assert.equal(top.code, 0);
  assert.equal(top.stdout.trim(), repo);
  for (const [key, val] of DROPPED_STATE_SAMPLES) {
    assert.throws(
      () => logRepoGit({ cwd: repo, env: { ...baseEnv, [key]: val } }, ["rev-parse", "--git-dir"]),
      { message: "GIT_* variables need Python" },
    );
  }

  // 2. commands-ledger/checkout.ts (admits benign + abs kept, defers on dropped and relative GIT_DIR/GIT_WORK_TREE)
  const ans = gitAnswer({ cwd: repo, assetsPath, env: keptEnv }, repo, [
    "rev-parse",
    "--show-toplevel",
  ]);
  assert.equal(ans, repo);
  for (const [key, val] of DROPPED_STATE_SAMPLES) {
    assert.throws(
      () =>
        gitAnswer({ cwd: repo, assetsPath, env: { ...baseEnv, [key]: val } }, repo, [
          "rev-parse",
          "--git-dir",
        ]),
      { message: "GIT_* variables need Python" },
    );
  }
  assert.throws(
    () =>
      gitAnswer({ cwd: repo, assetsPath, env: { ...baseEnv, GIT_DIR: ".git" } }, repo, [
        "rev-parse",
        "--git-dir",
      ]),
    { message: "relative Git selectors need Python" },
  );
  assert.throws(
    () =>
      gitAnswer({ cwd: repo, assetsPath, env: { ...baseEnv, GIT_WORK_TREE: "." } }, repo, [
        "rev-parse",
        "--git-dir",
      ]),
    { message: "relative Git selectors need Python" },
  );

  // 3. commands/ledger/history-assets.ts
  const ha = historyAssets(repo, assetsPath, keptEnv);
  assert.equal(ha.folder, home);
  for (const [key, val] of DROPPED_STATE_SAMPLES) {
    assert.throws(() => historyAssets(repo, assetsPath, { ...baseEnv, [key]: val }), {
      message: "GIT_* variables need Python",
    });
  }

  // 4. commands-dispatch/shorthand-scope.ts
  const receipt = {
    row: {
      event: "select-receipt",
      run_id: "r1",
      ref: "item-1",
      repo: "demo-repo",
      role: "reviewer",
      exact_shorthand: true,
    },
    assets: new Map(),
    view: {
      real: join(home, "ledger.jsonl"),
      entries: [],
      lineCount: 0,
      malformed: 0 as const,
      pending: [],
    },
  };
  const allowed = shorthandScope("item-1", receipt, { cwd: repo, repoRoot: repo, env: keptEnv });
  assert.deepEqual(allowed, { status: "allow" });
  for (const [key, val] of DROPPED_STATE_SAMPLES) {
    const deferred = shorthandScope("item-1", receipt, {
      cwd: repo,
      repoRoot: repo,
      env: { ...baseEnv, [key]: val },
    });
    assert.equal(deferred.status, "defer", `shorthandScope should defer on ${key}`);
  }

  // 5. commands/ops/usage.ts (native on benign + kept, defers silently with no writes on dropped, matches Python)
  const usageAssets = join(home, "usage-assets.yaml");
  writeFileSync(usageAssets, "preferences:\n  ledger:\n    usage_enabled: true\n", "utf8");
  const ledger = join(home, "usage-ledger.jsonl");
  const usageResult = runUsage(
    [
      "--assets",
      usageAssets,
      "--ledger",
      ledger,
      "--from",
      "manual",
      "--run-id",
      "r1",
      "--ref",
      "item-1",
      "--role",
      "reviewer",
      "--now",
      "2026-12-26T00:00:00Z",
    ],
    { cwd: repo, env: keptEnv },
  );
  assert.equal(usageResult.status, "handled");
  assert.equal(usageResult.exitCode, 0);
  assert.equal(existsSync(ledger), true);

  // Differential check against Python orch.py usage with benign GIT_* env
  const pyLedger = join(home, "py-usage-ledger.jsonl");
  const pyRun = spawnSync(
    "python3",
    [
      ORCH_PY,
      "usage",
      "--assets",
      usageAssets,
      "--ledger",
      pyLedger,
      "--from",
      "manual",
      "--run-id",
      "r1",
      "--ref",
      "item-1",
      "--role",
      "reviewer",
      "--now",
      "2026-12-26T00:00:00Z",
    ],
    { cwd: repo, env: keptEnv, encoding: "utf8" },
  );
  assert.equal(pyRun.status, 0, pyRun.stderr);
  assert.equal(usageResult.stdout, pyRun.stdout);
  assert.equal(usageResult.stderr, pyRun.stderr);

  const droppedLedger = join(home, "dropped-usage-ledger.jsonl");
  for (const [key, val] of DROPPED_STATE_SAMPLES) {
    const res = runUsage(
      [
        "--assets",
        usageAssets,
        "--ledger",
        droppedLedger,
        "--from",
        "manual",
        "--run-id",
        "r1",
        "--ref",
        "item-1",
        "--role",
        "reviewer",
        "--now",
        "2026-12-26T00:00:00Z",
      ],
      { cwd: repo, env: { ...baseEnv, [key]: val } },
    );
    assert.equal(res.status, "defer", `usage should defer on ${key}`);
    assert.equal(existsSync(droppedLedger), false, `usage defer on ${key} must write nothing`);
  }
});
