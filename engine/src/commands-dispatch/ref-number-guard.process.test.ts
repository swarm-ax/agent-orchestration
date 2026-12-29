import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import test from "node:test";

import { runSelect } from "../commands-routing/entry.ts";
import { invalidForgeRef } from "../commands/shared/forge-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import { flags, lines, receipt, sandbox } from "./verdict-harness.process.test.ts";

for (const [ref, label] of [
  ["github.com/o/r#618-ln5b", "618-ln5b"],
  ["#803-design", "803-design"],
] as const) {
  await test(`select refuses ${ref} before writes`, () => {
    const dir = realpathSync(mkdtempSync("/tmp/ref-select-"));
    try {
      const env = { cwd: dir, repoRoot: dir, assetsPath: `${dir}/assets.yaml`, env: { HOME: dir } };
      const result = runSelect(["--ref", ref], env);
      assert.deepEqual(result, {
        kind: "handled",
        exitCode: 1,
        stdout: `action: use a plain local label without '#' such as '--ref ${label}', or a numeric forge ref such as '...#618'\n`,
        stderr: "",
      });
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await test("dispatch rejects a historical invalid receipt without writes", () => {
  const dir = realpathSync(mkdtempSync("/tmp/ref-dispatch-"));
  try {
    const box = sandbox(
      {
        name: "old receipt",
        ledger: lines(receipt({ ref: "github.com/o/r#618-ln5b" })),
        strictState: true,
      },
      dir,
    );
    const before = box.state();
    const result = runDispatchCheck(flags(), {
      cwd: box.cwd,
      repoRoot: box.work,
      assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
      env: box.env,
    });
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 1,
      stdout:
        "action: rerun select with a plain local label without '#' such as '--ref 618-ln5b'\n",
      stderr: "",
    });
    assert.deepEqual(box.state(), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("forge suffixes require positive integers and URLs are untouched", () => {
  for (const ref of ["#0", "#01", "#", "repo#x", "repo#1#2"])
    assert.notEqual(invalidForgeRef(ref), undefined);
  for (const ref of ["#1", "repo#618", "618-ln5b", "https://example.test/#part"])
    assert.equal(invalidForgeRef(ref), undefined);
});

await test("dispatch rejects an invalid supplied ref without writes", () => {
  const dir = realpathSync(mkdtempSync("/tmp/ref-dispatch-input-"));
  try {
    const env = { cwd: dir, repoRoot: dir, assetsPath: `${dir}/assets.yaml`, env: { HOME: dir } };
    const result = runDispatchCheck(flags({ "--ref": "#803-design" }), env);
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 1,
      stdout:
        "action: rerun select with a plain local label without '#' such as '--ref 803-design'\n",
      stderr: "",
    });
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
