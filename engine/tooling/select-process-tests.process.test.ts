import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { scratchRoot } from "./scratch-root.ts";
import { selectProcessTests } from "./select-process-tests.ts";

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

void test("gitChangedPaths pins --no-renames so a cross-area git mv selects the old area subtree", () => {
  const root = mkdtempSync(join(scratchRoot(), "ao-select-rename-"));
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "diff.renames", "true");
    writeRepoFile(
      root,
      "engine/src/alpha/moved.ts",
      "export function computeMovedValue(n: number): number {\n  return n * 2 + 1;\n}\n",
    );
    writeRepoFile(root, "engine/src/alpha/alpha.process.test.ts", "export const alpha = true;\n");
    writeRepoFile(root, "engine/src/beta/beta.process.test.ts", "export const beta = true;\n");
    writeRepoFile(root, "engine/src/gamma/gamma.process.test.ts", "export const gamma = true;\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");

    git("mv", "engine/src/alpha/moved.ts", "engine/src/beta/moved.ts");
    git("commit", "-qm", "cross-area move");

    const result = selectProcessTests({
      event: "pull_request",
      base,
      repoRoot: root,
      weights: new Map(),
    });
    assert.equal(result.full, false);
    assert.deepEqual(result.files, [
      "src/alpha/alpha.process.test.ts",
      "src/beta/beta.process.test.ts",
    ]);
    assert.deepEqual(result.shards, ["1/1"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
