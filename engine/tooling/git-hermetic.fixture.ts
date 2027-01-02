import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

/**
 * Fixture-setup-only Git config env that disables system/global config and automatic maintenance
 * or GC. Never inject these `GIT_*` variables into an AO engine invocation's runtime `env`.
 */
export const GIT_HERMETIC_ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};

const REPO_REDIRECT_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"] as const;

/** Build a fixture-setup env with parent repo redirects removed and `GIT_HERMETIC_ENV` applied. */
export function hermeticGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of REPO_REDIRECT_ENV) delete env[key];
  return { ...env, ...GIT_HERMETIC_ENV };
}

/** Persist `maintenance.auto=false` and `gc.auto=0` into `repoDir`'s local Git config. */
export function disableGitMaintenance(repoDir: string, baseEnv?: NodeJS.ProcessEnv): void {
  const env = hermeticGitEnv(baseEnv);
  for (const [key, value] of [
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
  ] as const) {
    const done = spawnSync("git", ["-C", repoDir, "config", "--local", key, value], {
      env,
      encoding: "utf8",
    });
    assert.ifError(done.error);
    assert.equal(done.status, 0, done.stderr);
  }
}

/**
 * Initialize a hermetic Git repository with `--template=` and persisted `maintenance.auto=false`
 * and `gc.auto=0` so later engine/Python invocations never trigger background maintenance or GC.
 */
export function initHermeticGit(
  repoDir: string,
  options: { args?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): void {
  const env = hermeticGitEnv(options.env);
  const done = spawnSync(
    "git",
    [
      "-c",
      "maintenance.auto=false",
      "-c",
      "gc.auto=0",
      "init",
      "-q",
      "--template=",
      ...(options.args ?? []),
      repoDir,
    ],
    { env, encoding: "utf8" },
  );
  assert.ifError(done.error);
  assert.equal(done.status, 0, done.stderr);
  disableGitMaintenance(repoDir, options.env);
}
