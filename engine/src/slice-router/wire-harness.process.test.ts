import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { skillFile } from "../skill-dir.ts";

const cli = testCliEntry();
function run(home: string, python: boolean, args: string[]) {
  const command: [string, string] = python
    ? ["python3", skillFile("scripts/orch.py")]
    : [process.execPath, cli];
  const result = spawnSync(command[0], [command[1], ...args], {
    cwd: home,
    encoding: "utf8",
    timeout: 30000,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      AO_ENGINE: "ts",
      ...(python ? { _AO_HANDED_OFF: "1" } : {}),
    },
  });
  assert.ifError(result.error);
  return [result.status, result.stdout, result.stderr];
}

for (const prefix of [[], ["--harness", "demo"]]) {
  await test("keyed log rejects a changed harness after " + (prefix[1] ?? "no prefix"), (t) => {
    const args = "log --event friction --ref r --repo r --note n --idempotency-key k1".split(" ");
    const exercise = (python: boolean) => {
      const home = mkdtempSync(join(tmpdir(), "wire-key-"));
      execFileSync("git", ["init", "-q", home]);
      t.after(() => rmSync(home, { recursive: true, force: true }));
      assert.equal(run(home, python, [...prefix, ...args])[0], 0);
      return run(home, python, ["--harness", "other", ...args]);
    };
    const oracle = exercise(true);
    assert.equal(oracle[0], 1);
    assert.deepEqual(exercise(false), oracle);
  });
}

await test("land-check retry repeats the explicit harness", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wire-retry-"));
  execFileSync("git", ["init", "-q", home]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const args = [
    "--harness",
    "demo",
    "land-check",
    "--ref",
    "o/r#1",
    "--risk",
    "low",
    "--base",
    "a".repeat(40),
    "--head",
    "b".repeat(40),
  ];
  const oracle = run(home, true, args);
  assert.ok(String(oracle[1]).includes("--harness demo land-check"));
  assert.deepEqual(run(home, false, args), oracle);
});
