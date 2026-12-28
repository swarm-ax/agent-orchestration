import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { testCliEntry } from "../tooling/test-cli-entry.ts";

const node = [process.execPath, testCliEntry()];
const binary = process.env.AO_TEST_NATIVE_BIN;
const native =
  binary !== undefined
    ? [binary]
    : [process.execPath, fileURLToPath(new URL("./native.ts", import.meta.url))];

function run(entry: string[], cwd: string, args: string[]) {
  const { status, stdout, stderr } = spawnSync(
    entry[0] ?? process.execPath,
    [...entry.slice(1), "review-pack", ...args],
    { cwd, encoding: "utf8" },
  );
  return { status, stdout, stderr };
}

void test("review-pack preserves Node output and exits on both engine entries", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    join(cwd, "diff"),
    "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+debugger;\ndiff --git a/package-lock.json b/package-lock.json\n",
  );
  const diff = ["--diff", "diff"];
  for (const args of [
    ["--help"],
    diff,
    [...diff, "--json"],
    [...diff, "--sieve-only", "--json"],
    ["--base", "HEAD"],
    ["--unknown"],
  ]) {
    const expected = run(node, cwd, args);
    assert.equal(expected.status, args[0] === "--help" ? 0 : args[0] === "--diff" ? 1 : 2);
    assert.deepEqual(run(native, cwd, args), expected);
  }
  for (const entry of [node, native]) {
    for (const args of [diff, [...diff, "--json"], [...diff, "--json", "--sieve-only"]]) {
      const expected = run(node, cwd, args);
      const result = run(entry, cwd, [...args, "--out", "pack"]);
      assert.deepEqual(result, { status: 1, stdout: "", stderr: "" });
      assert.equal(readFileSync(join(cwd, "pack"), "utf8"), expected.stdout);
    }
    rmSync(join(cwd, "pack"));
  }
});

void test("review-pack refuses unsafe output paths without changing the target", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const patch = "--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+export const a = 1;\n";
  writeFileSync(join(cwd, "diff"), patch);
  symlinkSync("diff", join(cwd, "link"));
  symlinkSync(".", join(cwd, "parent"), "dir");
  for (const entry of [node, native]) {
    const result = run(entry, cwd, ["--diff", "diff", "--out", "parent/pack"]);
    assert.deepEqual(result, { status: 0, stdout: "", stderr: "" });
    assert.equal(
      readFileSync(join(cwd, "pack"), "utf8"),
      run(node, cwd, ["--diff", "diff"]).stdout,
    );
  }
  for (const path of ["link", ".", "parent/link", "missing/../diff", "missing/file", ""]) {
    const args = ["--diff", "diff", "--out", path];
    const expected = run(node, cwd, args);
    assert.equal(expected.status, 2);
    assert.ok(expected.stderr.includes("--out"));
    assert.deepEqual(run(native, cwd, args), expected);
    assert.equal(readFileSync(join(cwd, "diff"), "utf8"), patch);
  }
});
