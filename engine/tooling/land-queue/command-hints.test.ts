import { strict as assert } from "node:assert";
import { test } from "node:test";

import { attributeFailure } from "./attribution.ts";
import { commandHints } from "./command-hints.ts";
import { extractFailurePaths } from "./failure-paths.ts";

void test("a test label does not name a file inside another command", () => {
  const deferred = "engine/src/commands/retro/deferred.ts";
  const paths = extractFailurePaths(
    [],
    new Set([deferred, "other.ts"]),
    "✖ deferred: escalate: --assets stays deferred (3ms)",
  );
  const batch = [
    { number: 1, files: new Set([deferred]) },
    { number: 2, files: new Set(["other.ts"]) },
  ];
  assert.equal(attributeFailure(paths, batch).reason, "no-match");
});

void test("only command directories, flat modules and scripts implement a command", () => {
  const command = [
    "engine/src/commands/review-land/run.ts",
    "engine/src/commands-review-land/run.ts",
    "engine/src/commands-routing/review-land.ts",
    "engine/src/commands-routing/review-land-cap.ts",
    "skills/agent-orchestration/scripts/orch_review_land.py",
    "skills/agent-orchestration/scripts/orch_review_land_io.py",
  ];
  const other = [
    "engine/src/commands/retro/review-land.ts",
    "engine/src/commands-routing/review-lands.ts",
    "skills/agent-orchestration/scripts/orch_review.py",
  ];
  assert.deepEqual(commandHints(["✖ review-land: x"], new Set([...command, ...other]))?.(), [
    command,
  ]);
});

class CountingSet extends Set<string> {
  visited = 0;
  override [Symbol.iterator](): SetIterator<string> {
    const paths = super.values();
    const count = () => this.visited++;
    return paths.map((path) => {
      count();
      return path;
    });
  }
}

void test("resolving a full log tail of tokens reads each repository path once", () => {
  const tree = new CountingSet();
  for (let n = 0; n < 5000; n++) tree.add(`engine/src/commands-routing/command${n}.ts`);
  // Over 256 KB of failure lines, each naming a different token.
  const lines = Array.from({ length: 12_000 }, (_, n) => `✖ command${n}: failed`);
  assert.ok(lines.join("\n").length > 256 * 1024);
  assert.equal(commandHints(lines, tree)?.().length, tree.size);
  assert.equal(tree.visited, tree.size);
});

void test("an exact file match never indexes the repository for commands", () => {
  const file = "engine/src/commands-routing/escalate.ts";
  const tree = new CountingSet([file]);
  const paths = extractFailurePaths(
    [{ path: file, annotation_level: "failure", message: "✖ escalate: failed" }],
    tree,
  );
  const batch = [
    { number: 1, files: new Set([file]) },
    { number: 2, files: new Set(["other.ts"]) },
  ];
  assert.deepEqual(attributeFailure(paths, batch).suspects, [1]);
  assert.equal(tree.visited, 0);
  paths.commandHints?.();
  assert.equal(tree.visited, 1);
});
