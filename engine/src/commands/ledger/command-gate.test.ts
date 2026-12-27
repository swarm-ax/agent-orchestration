import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { prepareCommandGate } from "./command-gate.ts";

void test("a gate append failure after the plan commit returns a warning", () => {
  const cwd = mkdtempSync(join(tmpdir(), "command-gate-"));
  try {
    const ledger = join(cwd, "ledger.jsonl");
    const plan = join(cwd, "plan.md");
    const index = ledger + ".gates.json";
    const ref = "demo/#12";
    const pending = JSON.stringify({
      [`decide:${ref}`]: {
        gate: "decide",
        ref,
        reason: "owner",
        inputs: "original",
        grants: {},
        retry_after: null,
        followups: [],
      },
    });
    writeFileSync(index, pending);
    const record = prepareCommandGate(
      { cwd, assetsPath: join(cwd, "assets.yaml"), env: { HOME: cwd, AO_HOST_ID: "test-host" } },
      ledger,
      {
        gate: "decide",
        label: "#12",
        repo: "demo",
        root: cwd,
        now: "2026-12-25T12:00:00Z",
        inputs: null,
      },
    );
    const notes = record(() => {
      writeFileSync(plan, "decision committed\n");
      mkdirSync(ledger);
      return true;
    });
    assert.deepEqual(notes, [
      "note: gate telemetry could not be recorded; restore the local ledger and gate index",
    ]);
    assert.equal(readFileSync(plan, "utf8"), "decision committed\n");
    assert.equal(readFileSync(index, "utf8"), pending);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
