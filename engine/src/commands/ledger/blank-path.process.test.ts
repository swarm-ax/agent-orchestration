import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { runLedgerMutation } from "./entry.ts";

void test("friction refuses a blank ledger before writing", () => {
  const root = mkdtempSync(join(tmpdir(), "ao-blank-log-"));
  const work = join(root, "work");
  mkdirSync(work);
  const assets = join(root, "assets.yaml");
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assets,
    _AO_HANDED_OFF: "1",
  };
  const args = [
    "--event",
    "friction",
    "--ref",
    "r",
    "--note",
    "note",
    "--repo",
    "demo",
    "--category",
    "tool-economy",
    "--severity",
    "P2",
    "--unlinked",
    "--ledger",
    "  ",
  ];
  try {
    const py = spawnSync(
      "python3",
      ["-I", resolve("../skills/agent-orchestration/scripts/orch.py"), "log", ...args],
      { cwd: work, env, encoding: "utf8" },
    );
    assert.equal(py.status, 1);
    assert.ok((py.stdout + py.stderr).includes("requires a non-empty path"));
    assert.equal(
      runLedgerMutation("log", ["--ledger", "  ", "--help"], {
        cwd: work,
        assetsPath: assets,
        env,
        skillVersion: "unknown",
      }).status,
      "defer",
    );
    const result = runLedgerMutation("log", args, {
      cwd: work,
      assetsPath: assets,
      env,
      skillVersion: "unknown",
    });
    assert.equal(result.status, "defer", JSON.stringify({ result, files: readdirSync(work) }));
    assert.deepEqual(readdirSync(work), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
