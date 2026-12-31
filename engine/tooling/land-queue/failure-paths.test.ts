import { strict as assert } from "node:assert";
import { test } from "node:test";

import { extractFailurePaths } from "./failure-paths.ts";

const tree = new Set([
  "engine/src/commands-routing/defer-write-checks.ts",
  "a/shared.ts",
  "b/shared.ts",
  "lib/main.py",
]);
const annotation = (path: string, message = "") => ({ path, message, annotation_level: "failure" });

void test("incident 52653722642: package-relative annotation resolves and wins over logs", () => {
  assert.deepEqual(
    extractFailurePaths(
      [annotation("src/commands-routing/defer-write-checks.ts")],
      tree,
      "lib/main.py:2:1",
    ),
    {
      primary: ["engine/src/commands-routing/defer-write-checks.ts"],
      secondary: ["lib/main.py"],
      ambiguous: false,
    },
  );
});

void test("exact, absolute and unique suffix paths deduplicate; ambiguous suffix fails closed", () => {
  const file = "engine/src/commands-routing/defer-write-checks.ts";
  assert.deepEqual(
    extractFailurePaths(
      [
        annotation(file),
        annotation(`/home/runner/work/repo/repo/${file}`),
        annotation("shared.ts"),
      ],
      tree,
    ),
    {
      primary: [file],
      secondary: [],
      ambiguous: true,
    },
  );
});

void test("annotations have priority, only failures count, and controls cannot splice paths", () => {
  assert.deepEqual(
    extractFailurePaths(
      [
        { path: "lib/main.py", annotation_level: "warning" },
        annotation("\u001b[31mlib/main.py\u001b[0m", "lib/main.py:3:4"),
        annotation("lib/ma\u0000in.py"),
        annotation("../lib/main.py"),
        annotation("node_modules/lib/main.py"),
      ],
      tree,
    ),
    { primary: ["lib/main.py"], secondary: [], ambiguous: false },
  );
});

void test("generic bounded log fallback supports compiler, traceback and test output", () => {
  const log =
    'File "lib/main.py", line 4, in test\nFAIL engine/src/commands-routing/defer-write-checks.ts\n';
  assert.deepEqual(extractFailurePaths([annotation(".github")], tree, log).primary, [
    "lib/main.py",
    "engine/src/commands-routing/defer-write-checks.ts",
  ]);
  assert.deepEqual(
    extractFailurePaths([], tree, "x".repeat(300000) + "\nlib/main.py:10:2 error").primary,
    ["lib/main.py"],
  );
  assert.deepEqual(extractFailurePaths([], tree, "x".repeat(100000) + ":1:2").primary, []);
});

void test("ambiguous annotation cannot be rescued by a misleading log", () => {
  assert.deepEqual(extractFailurePaths([annotation("shared.ts")], tree, "lib/main.py:1:1"), {
    primary: [],
    secondary: [],
    ambiguous: true,
  });
});
