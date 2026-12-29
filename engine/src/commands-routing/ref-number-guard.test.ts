import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

for (const kind of ["paused plan", "review history"]) {
  void test(`select defers an invalid ref with ${kind}`, () => {
    const dir = realpathSync(mkdtempSync("/tmp/ref-held-"));
    try {
      const ref = "#gh-min-version";
      if (kind === "paused plan") {
        mkdirSync(`${dir}/plans`);
        writeFileSync(
          `${dir}/plans/p.md`,
          `# Plan\n\n## Current state\n<!-- orch:paused {"ref ${ref}": "wait"} -->\n`,
        );
      } else {
        writeFileSync(`${dir}/ledger.jsonl`, JSON.stringify({ event: "review-round", ref }) + "\n");
      }
      const env = { cwd: dir, repoRoot: dir, assetsPath: `${dir}/assets.yaml`, env: { HOME: dir } };
      assert.equal(runSelect(["--ref", ref], env).kind, "defer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
