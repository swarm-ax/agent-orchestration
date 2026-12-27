import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import test from "node:test";

import { extractRelativeImports } from "../engine-source-hash.ts";
import { isGlobalInput, selectProcessTests } from "../select-process-tests.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ENGINE_ROOT = join(REPO_ROOT, "engine");

function runTestsClosure(): string[] {
  const seen = new Set<string>(["tooling/run-tests.ts"]);
  const queue = ["tooling/run-tests.ts"];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) continue;
    const source = readFileSync(join(ENGINE_ROOT, current), "utf8");
    for (const spec of extractRelativeImports(source, current)) {
      const target = posix.normalize(posix.join(posix.dirname(current), spec));
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return [...seen].sort().map((rel) => `engine/${rel}`);
}

void test("every file imported by run-tests.ts has global process-test selection scope", () => {
  const fullRef = selectProcessTests({ event: "merge_group", repoRoot: REPO_ROOT });
  assert.equal(fullRef.full, true);
  assert.ok(fullRef.files.includes("src/dispatcher.process.test.ts"));

  const closure = runTestsClosure();
  for (const expected of [
    "engine/tooling/run-tests.ts",
    "engine/tooling/scratch-dir.ts",
    "engine/tooling/scratch-place.ts",
    "engine/tooling/cgroup.ts",
    "engine/tooling/local-priority.ts",
  ]) {
    assert.ok(closure.includes(expected), `${expected} must be in run-tests.ts closure`);
  }

  for (const repoPath of closure) {
    assert.equal(
      isGlobalInput(repoPath),
      true,
      `${repoPath} is imported by run-tests.ts and must be in GLOBAL_INPUT_FILES`,
    );
    const result = selectProcessTests({
      event: "pull_request",
      changedPaths: [repoPath],
      repoRoot: REPO_ROOT,
    });
    assert.equal(result.full, true, repoPath);
    assert.equal(result.files.length, fullRef.files.length, repoPath);
    assert.ok(result.files.includes("src/dispatcher.process.test.ts"), repoPath);
  }
});
