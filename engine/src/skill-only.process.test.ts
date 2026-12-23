import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

void test("a deferred CLI command uses the installed skill without a checkout", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "skill only "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const skill = join(cwd, "skills/agent-orchestration");
  cpSync(new URL("../../skills/agent-orchestration", import.meta.url), skill, { recursive: true });
  const cli = join(skill, "scripts/orch.py");
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    AO_ENGINE_DIR: join(cwd, "engine"),
    AO_PYTHON_CLI: cli,
  };
  const options = { cwd, env, encoding: "utf8" } as const;
  const args = ["classify", "--help"];
  const expected = spawnSync("python3", [cli, ...args], options);
  assert.equal(expected.status, 0, expected.stderr);
  const binary = process.env.AO_TEST_RELEASE ?? "";
  const actual =
    binary !== ""
      ? spawnSync(binary, args, options)
      : spawnSync(
          process.execPath,
          [new URL("./native.ts", import.meta.url).pathname, ...args],
          options,
        );
  assert.equal(actual.status, 0, actual.stderr);
  assert.equal(actual.stdout, expected.stdout);
  assert.equal(actual.stderr, expected.stderr);
});
