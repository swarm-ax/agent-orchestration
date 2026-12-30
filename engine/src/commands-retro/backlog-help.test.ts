import assert from "node:assert/strict";
import { test } from "node:test";

import { runBacklog } from "./backlog.ts";

const run = (env: Record<string, string>) =>
  runBacklog(["--help"], { cwd: "/", assetsPath: "/nonexistent", env });

void test("backlog prints the same native help under color and encoding overrides", () => {
  assert.equal(run({}).status, "handled");
  for (const env of [
    { FORCE_COLOR: "1" },
    { PYTHON_COLORS: "1" },
    { PYTHONIOENCODING: "utf-16" },
    { PYTHONIOENCODING: "latin-1" },
  ])
    assert.deepEqual(run(env), run({}), JSON.stringify(env));
});
