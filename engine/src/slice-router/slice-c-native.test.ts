import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SLICE_C_COMMANDS, dispatchSliceC, type SliceCContext } from "./entry.ts";
import { dispatchSliceCNative, isSliceCNative } from "./slice-c-native.ts";

const ARGV: Record<string, string[]> = {
  plan: ["reopen", "gone.md"],
  item: ["gone", "a"],
  decide: ["gone", "a", "--reject"],
  pause: ["--plan", "gone.md", "--reason", "hold"],
  resume: ["--plan", "gone.md"],
  "plan-check": ["gone.md"],
  log: ["--event", "friction"],
  history: [],
  report: [],
  "ledger-check": [],
  handback: ["--ref", "missing", "--query", "summary"],
  digest: ["--from", "t3", "--source", "missing.json"],
  board: [],
  tick: [],
  snapshot: [],
  "retro-check": ["--repo", "owner/repo"],
  backlog: [],
  usage: [],
  check: ["--available", "@missing.json"],
  "prod-check": ["--target", "host-a"],
  "operator-turn": ["status"],
  status: ["alpha", "low", "--now", "2026-01-02T01:02:03+00:00"],
  exhaust: ["alpha", "limit", "--run-id", "fixed", "--now", "2026-01-02T01:02:03+00:00"],
  failure: ["boom", "--ref", "x", "--dry-run"],
  followups: [],
  probe: ["--capabilities"],
  worktrees: [],
  "land-check": ["--ref", "item-7", "--risk", "low"],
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

void test("the native binary carries all 28 Slice C commands", () => {
  assert.equal(SLICE_C_COMMANDS.length, 28);
  for (const command of SLICE_C_COMMANDS) {
    assert.equal(isSliceCNative(command), true, command);
    assert.ok(command in ARGV, `${command} has no sample arguments`);
  }
});

void test("each native command decides exactly what the full dispatcher decides", () => {
  inSandbox((ctx) => {
    for (const command of SLICE_C_COMMANDS) {
      const argv = ARGV[command] ?? [];
      assert.deepEqual(
        dispatchSliceCNative(command, argv, ctx),
        dispatchSliceC(command, argv, ctx),
        command,
      );
    }
  });
});

void test("an unknown command is deferred", () => {
  inSandbox((ctx) => {
    assert.equal(isSliceCNative("nope"), false);
    assert.equal(dispatchSliceCNative("nope", [], ctx).status, "defer");
  });
});
