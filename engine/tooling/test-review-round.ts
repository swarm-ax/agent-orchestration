import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const skill = fileURLToPath(new URL("../../skills/agent-orchestration", import.meta.url));

export function assertReviewRoundWithoutPython(
  file: string,
  lead: readonly string[],
  env: NodeJS.ProcessEnv,
  logPath: string,
): void {
  // Review admission inspects the caller's Git refs before diagnosing a missing adapter.
  const cwd = dirname(logPath);
  const common = {
    HOME: env.HOME,
    AO_SKILL_DIR: skill,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    LC_ALL: "C.UTF-8",
  };
  const native = { ...common, PATH: env.PATH, AO_ALLOW_PYTHON: env.AO_ALLOW_PYTHON };
  for (const [argv, code] of [
    [["review-round", "--definitely-not-a-flag"], 2],
    [["review-round", "--ref", "item-1", "--land"], 3],
  ] as const) {
    const expected = spawnSync("python3", [join(skill, "scripts/orch.py"), ...argv], {
      cwd,
      env: { ...common, PATH: process.env.PATH, AO_ENGINE: "python", AO_ALLOW_PYTHON: "1" },
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, code, expected.stderr.toString());
    const actual = spawnSync(file, [...lead, ...argv], { cwd, env: native });
    assert.ifError(actual.error);
    assert.equal(actual.status, expected.status, actual.stderr.toString());
    assert.deepEqual(actual.stdout, expected.stdout);
    assert.deepEqual(actual.stderr, expected.stderr);
    assert.equal(existsSync(logPath), false, "python stub must not run on native diagnostics");
  }

  const deferred = spawnSync(file, [...lead, "review-round", "--ref", "item-1", "--dirty"], {
    cwd,
    env: native,
    encoding: "utf8",
  });
  assert.equal(deferred.status, 1, deferred.stderr);
  assert.equal(deferred.stdout, "");
  assert.equal(
    deferred.stderr,
    "error: dirty is not ported\naction: this orch review-round call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset so Python answers\n",
  );
  assert.equal(existsSync(logPath), false, "python stub must not run on deferred command");
}
