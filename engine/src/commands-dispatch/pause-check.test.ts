import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { requireNoPause } from "./pause-check.ts";

await test("unrelated plain refs pass, while possible matches defer", () => {
  const dir = mkdtempSync("/tmp/pause-check-");
  try {
    writeFileSync(
      join(dir, "p.md"),
      [
        "## Current state",
        "| ID | Item | State | PR / issue | Needs owner |",
        "| --- | --- | --- | --- | --- |",
        "| A | Work | pending | task-alpha | |",
        '<!-- orch:paused {"item A":"wait"} -->',
      ].join("\n"),
    );
    assert.doesNotThrow(() => requireNoPause(dir, "task-beta", undefined, "task-beta"));
    assert.throws(() => requireNoPause(dir, "task-alpha", undefined, "task-alpha"), {
      message: "a plan may pause this ref",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
