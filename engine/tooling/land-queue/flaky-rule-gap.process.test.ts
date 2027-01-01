import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { lintBefore } from "./flaky-rule-gap.ts";

void test("checks the exact push base at the original path and restores the checkout", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ao-rule-gap-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  mkdirSync(join(repo, "engine"));
  symlinkSync(join(import.meta.dirname, "../../node_modules"), join(repo, "engine/node_modules"));
  writeFileSync(join(repo, "engine/.oxlintrc.json"), '{"rules":{"no-debugger":"error"}}');
  const file = "engine/driver.test.ts";
  const full = join(repo, file);
  const commit = (body: string) => {
    writeFileSync(full, body);
    git("add", file);
    git("-c", "commit.gpgsign=false", "commit", "-qm", "test update");
    return git("rev-parse", "HEAD");
  };
  const before = commit("debugger;\n");
  commit("export {};\n");
  commit("export const fixed = true;\n");
  assert.equal(lintBefore(repo, before, file), false);
  assert.equal(lintBefore(repo, git("rev-parse", "HEAD^"), file), true);
  assert.equal(readFileSync(full, "utf8"), "export const fixed = true;\n");
  assert.equal(git("diff"), "");
});
