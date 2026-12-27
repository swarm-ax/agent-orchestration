import assert from "node:assert/strict";
import test from "node:test";

import { handled } from "../selection/types.ts";
import { runtimeNotes } from "./check-runtime.ts";
import { opsResult } from "./result.ts";

const cutover = {
  defaultEngine: "ts",
  allowPython: false,
  lastPython: { tag: "v0.0.0-fixture", migrationReference: "references/no-python.md" },
} as const;

await test("runtime notes retain the active default and accept the TS-only runtime without sources", () => {
  const missing = "/nonexistent";
  assert.deepEqual(runtimeNotes(undefined, {}, missing), []);
  assert.deepEqual(runtimeNotes(undefined, {}, missing, cutover), []);
  assert.deepEqual(runtimeNotes(undefined, { AO_ENGINE: "ts" }, missing, cutover), []);
});

await test("check exits with exactly one migration action when either Python pin is present", () => {
  const preferences = new Map([["runtime", new Map([["engine", "python"]])]]);
  const verify = (prefs: typeof preferences | undefined, env: Record<string, string>) => {
    const result = opsResult(() => handled(0, runtimeNotes(prefs, env, undefined, cutover)));
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "");
    const actions = result.stderr.split("\n").filter((line) => line.startsWith("action:"));
    assert.equal(actions.length, 1);
    assert.equal(
      actions[0],
      "action: install the last Python release with npx skills add " +
        "swarm-ax/agent-orchestration@v0.0.0-fixture or see references/no-python.md",
    );
  };
  verify(undefined, { AO_ENGINE: "python" });
  verify(preferences, { AO_ENGINE: "ts" });
});
