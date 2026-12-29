import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { makeRepoFixture } from "../src/commands/landing/node-compositor-fixture.test.ts";
import { makeBox, reset, withCheckout } from "../src/rpc-parity.fixture.ts";
import {
  disableGitMaintenance,
  GIT_HERMETIC_ENV,
  initHermeticGit,
} from "./git-hermetic.fixture.ts";
import { makeRepo } from "./parity/fixtures/review-text-history.fixture.ts";

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...extra,
  };
}

function assertLocalMaintenanceOff(repoDir: string, label: string): void {
  const env = cleanEnv();
  for (const [key, expected] of [
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
  ] as const) {
    const res = spawnSync("git", ["-C", repoDir, "config", "--local", "--get", key], {
      env,
      encoding: "utf8",
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, `${label}: ${key} missing (${res.stderr})`);
    assert.equal(res.stdout.trim(), expected, `${label}: ${key}`);
  }
}

function withDecoyGitDir(t: TestContext, fn: (root: string, decoyGitDir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "ao-git-hermetic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const decoy = join(root, "decoy");
  const init = spawnSync("git", ["init", "-q", decoy], { env: cleanEnv(), encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const decoyGitDir = join(decoy, ".git");
  const prev = process.env["GIT_DIR"];
  process.env["GIT_DIR"] = decoyGitDir;
  t.after(() => {
    if (prev === undefined) delete process.env["GIT_DIR"];
    else process.env["GIT_DIR"] = prev;
  });
  fn(root, decoyGitDir);
}

void test("initHermeticGit persists maintenance.auto=false and gc.auto=0 even with parent GIT_DIR", (t) => {
  withDecoyGitDir(t, (root, decoyGitDir) => {
    const repo = join(root, "repo");
    const bare = join(root, "bare.git");
    initHermeticGit(repo, { args: ["-b", "main"], env: cleanEnv({ GIT_DIR: decoyGitDir }) });
    initHermeticGit(bare, {
      args: ["--bare", "-b", "main"],
      env: cleanEnv({ GIT_DIR: decoyGitDir }),
    });
    assertLocalMaintenanceOff(repo, "work repo");
    assertLocalMaintenanceOff(bare, "bare repo");
    const decoyCheck = spawnSync(
      "git",
      ["-C", join(root, "decoy"), "config", "--local", "--get", "maintenance.auto"],
      { env: cleanEnv(), encoding: "utf8" },
    );
    assert.notEqual(decoyCheck.status, 0, "decoy GIT_DIR must not be modified");
  });
});

void test("disableGitMaintenance updates an existing repo and GIT_HERMETIC_ENV avoids engine pollution", (t) => {
  withDecoyGitDir(t, (root) => {
    const repo = join(root, "existing");
    const init = spawnSync("git", ["init", "-q", repo], { env: cleanEnv(), encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    disableGitMaintenance(repo, cleanEnv());
    assertLocalMaintenanceOff(repo, "existing repo");
    const env = cleanEnv(GIT_HERMETIC_ENV);
    assert.equal(env["GIT_CONFIG_COUNT"], "2");
    assert.equal(env["GIT_CONFIG_KEY_0"], "maintenance.auto");
    assert.equal(env["GIT_CONFIG_VALUE_0"], "false");
    assert.equal(env["GIT_CONFIG_KEY_1"], "gc.auto");
    assert.equal(env["GIT_CONFIG_VALUE_1"], "0");
  });
});

void test("shared git fixtures persist maintenance.auto=false and gc.auto=0 without GIT_* in runtime env", (t) => {
  withDecoyGitDir(t, () => {
    const box = makeBox(t);
    assert.deepEqual(
      Object.keys(box.env).filter((k) => k.startsWith("GIT_")),
      [],
    );
    reset(box, withCheckout);
    assertLocalMaintenanceOff(box.cwd, "rpc-parity withCheckout");

    const compositor = makeRepoFixture();
    t.after(() => rmSync(compositor.dir, { recursive: true, force: true }));
    assertLocalMaintenanceOff(compositor.repo, "node-compositor-fixture repo");
    assertLocalMaintenanceOff(join(compositor.dir, "origin.git"), "node-compositor-fixture bare");

    const hist = makeRepo(spawnSync, "hermetic-check");
    assertLocalMaintenanceOff(hist.cwd, "review-text-history.fixture");
  });
});
