import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SLICE_C_COMMANDS, dispatchSliceC, type SliceCContext } from "./entry.ts";
import { SLICE_C_NATIVE_COMMANDS, dispatchSliceCNative } from "./slice-c-native.ts";

const ARGV: Record<string, string[]> = {
  item: ["gone", "a"],
  decide: ["gone", "a", "--reject"],
  "plan-check": ["gone.md"],
  board: [],
  snapshot: [],
  check: ["--available", "@missing.json"],
};

function inSandbox(run: (ctx: SliceCContext) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "slice-c-native-"));
  try {
    const env = { HOME: dir, PATH: process.env.PATH, AGENT_ORCHESTRATION_ASSETS: `${dir}/a.yaml` };
    const assets = { preferences: { runtime: { engine: "ts" } } };
    run({ route: { assets, env, nativeAvailable: true, nodeAvailable: true }, cwd: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("the native subset names real Slice C commands and leaves the locking ones out", () => {
  for (const command of SLICE_C_NATIVE_COMMANDS) {
    assert.ok((SLICE_C_COMMANDS as readonly string[]).includes(command), command);
    assert.ok(command in ARGV, `${command} has no sample arguments`);
  }
  for (const out of [
    "plan",
    "pause",
    "resume",
    "log",
    "tick",
    "retro-check",
    "backlog",
    "usage",
    "operator-turn",
  ])
    assert.equal(SLICE_C_NATIVE_COMMANDS.includes(out), false, out);
});

void test("each native command decides exactly what the full dispatcher decides", () => {
  inSandbox((ctx) => {
    for (const command of SLICE_C_NATIVE_COMMANDS) {
      const argv = ARGV[command] ?? [];
      assert.deepEqual(
        dispatchSliceCNative(command, argv, ctx),
        dispatchSliceC(command, argv, ctx),
        command,
      );
    }
  });
});

void test("a command the native subset does not carry is deferred", () => {
  inSandbox((ctx) => {
    for (const command of [
      "plan",
      "log",
      "tick",
      "retro-check",
      "usage",
      "operator-turn",
      "nope",
    ]) {
      const result = dispatchSliceCNative(command, [], ctx);
      assert.equal(result.status, "defer", command);
    }
  });
});
