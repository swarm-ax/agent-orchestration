import assert from "node:assert/strict";
import { test } from "node:test";

import { unweighted } from "./added-weights.ts";

void test("only added sharded process tests without a weight are reported", () => {
  const added = [
    "engine/src/a.process.test.ts",
    "engine/src/b.process.test.ts",
    "engine/src/daemon.process.test.ts",
  ];
  assert.deepEqual(unweighted(added, new Map([["src/a.process.test.ts", 1]])), [
    "src/b.process.test.ts",
  ]);
});
