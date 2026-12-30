import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runSnapshot, runTick } from "./entry.ts";

const sandbox = (cwd: string) => ({
  cwd,
  home: cwd,
  assetsPath: join(cwd, "assets.yaml"),
  env: { HOME: cwd, LANG: "C.UTF-8", PATH: process.env.PATH },
});

await test("syntax errors need neither a host nor a lock", () => {
  const cwd = mkdtempSync(join(tmpdir(), "tick-args-"));
  try {
    const host = sandbox(cwd);
    assert.deepEqual(runTick(["--snapshott=x", "--snapshott=y"], host), {
      status: "handled",
      exitCode: 2,
      stdout: "",
      stderr:
        "usage: orch.py [-h] <command> ...\norch.py: error: unrecognized arguments: --snapshott=x --snapshott=y\nunknown flag '--snapshott'; did you mean '--snapshot'?\n",
    });
    assert.deepEqual(runSnapshot(["--from=code", "--from=code", "page"], host), {
      status: "handled",
      exitCode: 2,
      stdout: "",
      stderr:
        "usage: orch.py snapshot [options]\norch.py snapshot: error: argument --from: invalid choice: 'code'; valid values: codex|t3; did you mean 'codex'?\n",
    });
    assert.deepEqual(readdirSync(cwd), []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

await test("literal listing after -- writes only IDs within checkout policy", () => {
  const cwd = mkdtempSync(join(tmpdir(), "snapshot-args-"));
  try {
    mkdirSync(join(cwd, ".agents"));
    writeFileSync(join(cwd, ".agents/orchestration.md"), '- Board: {"thread_id_max_chars": 3}\n');
    writeFileSync(
      join(cwd, "--help"),
      JSON.stringify({
        threads: [
          { threadId: "abc", status: "running" },
          { threadId: "abcd", status: "running" },
        ],
      }),
    );
    const result = runSnapshot(["--from=t3", "--out", "out.json", "--", "--help"], sandbox(cwd));
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0);
    assert.equal(result.stderr, "");
    const saved = JSON.parse(readFileSync(join(cwd, "out.json"), "utf8")) as {
      threads: { id: string }[];
    };
    assert.deepEqual(
      saved.threads.map((row) => row.id),
      ["abc"],
    );
    assert.deepEqual(readdirSync(cwd).sort(), ["--help", ".agents", "out.json"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
