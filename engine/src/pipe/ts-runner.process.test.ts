import assert from "node:assert/strict";
import { test } from "node:test";

import { isolatedTs } from "../../tooling/tests/ts-transport.ts";

void test("pipe returns CLI streams without Python", async (t) => {
  const { dir } = isolatedTs(t);
  const { executePipe } = (await import(
    dir + "/engine/src/pipe/executor.ts"
  )) as typeof import("./executor.ts");
  const result = executePipe({ steps: [{ id: "help", operation: "check", args: { help: true } }] });
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.ok(JSON.stringify(result.steps).includes("usage: orch.py check"));
});
