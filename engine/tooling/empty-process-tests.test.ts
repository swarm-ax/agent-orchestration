import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { addedProcessTests, checkProcessTests } from "./empty-process-tests.ts";

void test("new process helpers fail until they register a test", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-empty-process-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "fixture.process.test.ts");
  writeFileSync(file, '// test("comment", () => {});\nexport const helper = 1;\n');
  assert.equal(checkProcessTests([file]), 1);
  writeFileSync(file, 'import { test as check } from "node:test";\ncheck("works", () => {});\n');
  assert.equal(checkProcessTests([file]), 0);
});

void test("guard checks newly added committed, staged and untracked process files only", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ao-added-process-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  mkdirSync(join(root, "engine"));
  writeFileSync(join(root, "engine/legacy.process.test.ts"), "export const old = 1;\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  writeFileSync(join(root, "engine/legacy.process.test.ts"), "export const changed = 1;\n");
  writeFileSync(join(root, "engine/staged.process.test.ts"), "export const staged = 1;\n");
  git("add", "engine/staged.process.test.ts");
  writeFileSync(join(root, "engine/new.process.test.ts"), "export const fresh = 1;\n");
  writeFileSync(join(root, "engine/other.test.ts"), "export const other = 1;\n");
  assert.deepEqual(addedProcessTests(base, root), [
    "engine/new.process.test.ts",
    "engine/staged.process.test.ts",
  ]);
  assert.equal(checkProcessTests(addedProcessTests(base, root).map((file) => join(root, file))), 1);
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "added");
  assert.deepEqual(addedProcessTests(base, root), [
    "engine/new.process.test.ts",
    "engine/staged.process.test.ts",
  ]);
});

void test("explicit files are checked without git or a candidate base", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-explicit-process-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "example.process.test.ts");
  const module = new URL("./empty-process-tests.ts", import.meta.url).href;
  const run = () =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {runEmptyProcessGuard} from ${JSON.stringify(module)}; process.exitCode = runEmptyProcessGuard([${JSON.stringify(file)}]);`,
      ],
      { cwd: dir, env: { ...process.env, CANDIDATE_BASE: "", PATH: dir }, encoding: "utf8" },
    );
  writeFileSync(file, "export const helper = 1;\n");
  assert.equal(run().status, 1);
  writeFileSync(file, 'import test from "node:test"; test("ok", () => {});\n');
  assert.equal(run().status, 0);
});
