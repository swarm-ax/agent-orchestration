// Differential test: Python _run_git and runGit return the same code and text.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { gitEnv, runGit, spawnExec } from "./entry.ts";

const root = new URL("../../../", import.meta.url);
const reference = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
repo, calls = json.load(sys.stdin)
print(json.dumps([list(orch._run_git(repo, *argv)) for argv in calls]))
`;

void test("runs git like the Python reference", () => {
  const repo = mkdtempSync(join(tmpdir(), "core-git-"));
  const env = { ...gitEnv(process.env), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => runGit(spawnExec, args, { cwd: repo, env });
  try {
    writeFileSync(join(repo, "crlf.txt"), "one\r\ntwo\rthree\n");
    writeFileSync(join(repo, "café ☕.txt"), "unicode\n");
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["add", "."],
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "-q",
        "-m",
        "first; echo no-shell",
      ],
    ]) {
      const setup = git(...args);
      assert.equal(setup.code, 0, setup.text);
    }
    const calls = [
      ["log", "-1", "--format=%s"],
      ["show", "HEAD:crlf.txt"],
      ["ls-files", "-z"],
      ["-c", "core.quotePath=true", "ls-files"],
      ["cat-file", "-t", "0000000000000000000000000000000000000000"],
      ["rev-parse", "--verify", "missing-branch"],
      ["not-a-command"],
      ["status", "--porcelain"],
    ];
    const result = spawnSync("python3", ["-c", reference], {
      cwd: root,
      encoding: "utf8",
      env: { ...env, PYTHONIOENCODING: "utf-8" },
      input: JSON.stringify([repo, calls]),
    });
    assert.equal(result.status, 0, result.stderr);
    const expected = JSON.parse(result.stdout) as unknown[];
    calls.forEach((args, index) => {
      const actual = git(...args);
      assert.deepEqual([actual.code, actual.text], expected[index], args.join(" "));
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
