// Architecture check for #1500: hermetic-git.ts is the only review-pack source that can spawn git,
// so every decision-feeding call gets its fixed argv and environment.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";

const spawns = pythonRegex(String.raw`\bchild_process\b|\b(?:runGit|spawnExec|spawnOutcome)\b`);

/** Non-test TypeScript sources under DIR that can spawn git, except the helper itself. */
function spawners(dir: string, helper: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.includes(".test."))
    .map((file) => join(dir, file))
    .filter((file) => file !== helper && spawns.test(readFileSync(file, "utf8")));
}

void test("no review-pack source but hermetic-git.ts spawns git", () => {
  const here = import.meta.dirname;
  const helper = join(here, "hermetic-git.ts");
  assert.ok(spawns.test(readFileSync(helper, "utf8")));
  assert.deepEqual(spawners(here, helper), []);
  assert.ok(!spawns.test(readFileSync(join(here, "..", "tools-cli-diff.ts"), "utf8")));
});

void test("the spawn scan reaches subdirectories and spares only the exact helper path", (t) => {
  const tree = mkdtempSync(join(tmpdir(), "ao-spawn-scan-"));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  const spawn = 'import { spawn } from "node:child_process";\nspawn("git", ["diff"]);\n';
  for (const file of ["top.ts", "sub/sample.ts", "sub/hermetic-git.ts", "hermetic-git.ts"]) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    writeFileSync(join(tree, file), spawn);
  }
  writeFileSync(join(tree, "sub/sample.test.ts"), spawn);
  assert.deepEqual(spawners(tree, join(tree, "hermetic-git.ts")).sort(), [
    join(tree, "sub/hermetic-git.ts"),
    join(tree, "sub/sample.ts"),
    join(tree, "top.ts"),
  ]);
});
