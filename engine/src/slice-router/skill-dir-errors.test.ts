import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { dispatchSliceC } from "./slice-c.ts";

const box = mkdtempSync(join(tmpdir(), "ao-slice-c-skill-dir-"));
after(() => rmSync(box, { recursive: true, force: true }));

function makeContext(skillDir: string) {
  const dir = join(box, "work");
  mkdirSync(dir, { recursive: true });
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, "{}\n");
  return {
    cwd: dir,
    route: {
      env: {
        HOME: dir,
        PATH: process.env.PATH ?? "",
        AGENT_ORCHESTRATION_ASSETS: assets,
        AO_SKILL_DIR: skillDir,
      },
      assets: { preferences: { runtime: { engine: "ts" } } },
      nativeAvailable: false,
      nodeAvailable: true,
    },
  };
}

void test("dispatchSliceC surfaces invalid AO_SKILL_DIR on log instead of deferring", () => {
  const missing = join(box, "does-not-exist");
  const result = dispatchSliceC(
    "log",
    [
      "--event",
      "select",
      "--repo",
      "r",
      "--complexity",
      "trivial",
      "--risk",
      "low",
      "--provider",
      "p",
      "--model",
      "m",
      "--effort",
      "low",
      "--role",
      "reviewer",
    ],
    makeContext(missing),
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.ok(result.stdout.startsWith("action: ") && result.stdout.includes("AO_SKILL_DIR"));
});

void test("dispatchSliceC surfaces invalid AO_SKILL_DIR on retro-check instead of deferring", () => {
  const missing = join(box, "does-not-exist");
  const result = dispatchSliceC(
    "retro-check",
    ["--repo", "r", "--dispatch", "missing-ref"],
    makeContext(missing),
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.ok(result.stdout.startsWith("action: ") && result.stdout.includes("AO_SKILL_DIR"));
});
