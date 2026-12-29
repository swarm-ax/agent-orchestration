import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import test from "node:test";

import { invalidForgeRef } from "../commands/shared/forge-ref.ts";
import { runSelect } from "./entry.ts";

for (const [ref, label] of [
  ["github.com/o/r#618-ln5b", "618-ln5b"],
  ["#803-design", "803-design"],
] as const) {
  void test(`select refuses ${ref} before writes`, () => {
    const dir = realpathSync(mkdtempSync("/tmp/ref-select-"));
    try {
      const env = { cwd: dir, repoRoot: dir, assetsPath: `${dir}/assets.yaml`, env: { HOME: dir } };
      assert.deepEqual(runSelect(["--ref", ref], env), {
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

void test("forge suffixes require positive integers and URLs are untouched", () => {
  for (const ref of ["#0", "#01", "#", "repo#x", "repo#1#2"])
    assert.notEqual(invalidForgeRef(ref), undefined);
  for (const ref of ["#1", "repo#618", "618-ln5b", "https://example.test/#part"])
    assert.equal(invalidForgeRef(ref), undefined);
});
