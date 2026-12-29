import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parseCommand } from "./coordinator.ts";

void test("the command line accepts only the mode that the caller selected", () => {
  const live = ["plan", "--mode=live"];
  assert.equal(parseCommand(live, 9, "1", "live").batchId, "9-1");
  assert.throws(() => parseCommand(live, 9, "1"), /invalid mode/u);
  for (const argv of [["plan"], ["plan", "--mode=shadow"], [...live, "--mode=shadow"]])
    assert.throws(() => parseCommand(argv, 9, "1", "live"), /invalid mode/u);
});

void test("the live module never adds a label, clears the WAL or pushes a candidate unleased", () => {
  const source = ["live.ts", "certify.ts"]
    .map((name) => readFileSync(new URL(name, import.meta.url), "utf8"))
    .join("");
  assert.doesNotMatch(source, /addLabel|clearWalCas|pushCandidate|setBody|deleteBranch/u);
  assert.equal(source.match(/pushAtomicLand\(/gu)?.length, 1);
});
