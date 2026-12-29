import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { dispatchSliceBNative } from "./slice-b-native.ts";

void test("native review-round refuses forge state without a run ID after checking compatibility", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "review-forge-state-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const route = {
    assets: { preferences: { runtime: { engine: "ts" } } },
    env: { HOME: cwd, PATH: process.env.PATH },
    nativeAvailable: true,
    nodeAvailable: false,
  };
  const args = ["--forge-state=missing.json", "--ref", "item-42"];
  const run = (argv: string[]) => dispatchSliceBNative("review-round", argv, { cwd, route });
  const refusal = {
    status: "handled",
    exitCode: 1,
    stdout: "action: pass --run-id from the independent reviewer run\n",
    stderr: "",
  };
  assert.deepEqual(run(args), refusal);
  assert.deepEqual(run(["--ref=item-42", "--forge-state", "missing.json"]), refusal);
  assert.equal(run([...args, "--run-id", "review-42"]).status, "defer");
  assert.deepEqual(run(["--ref", "--forge-state", "missing.json"]), {
    status: "handled",
    exitCode: 2,
    stdout: "",
    stderr:
      "usage: orch.py review-round [options] [--assets FILE]\n" +
      "orch.py review-round: error: argument --ref: expected one argument\n",
  });
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Skill-version: >=999.0.0\n");
  assert.equal(run(args).status, "defer");
});
