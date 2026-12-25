import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkOraclePins, needsOraclePin, releasedCommands } from "./oracle-pin-guard.ts";

const engineRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

function makeFixture(released: string, testBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), "oracle-pin-guard-"));
  mkdirSync(join(dir, "skills/agent-orchestration/scripts"), { recursive: true });
  mkdirSync(join(dir, "engine/src"), { recursive: true });
  writeFileSync(
    join(dir, "skills/agent-orchestration/scripts/orch-launcher.sh"),
    `#!/bin/sh\nRELEASED='${released}'\n`,
  );
  writeFileSync(join(dir, "engine/src/sample.process.test.ts"), testBody);
  return dir;
}

void test("releasedCommands reads RELEASED from orch-launcher.sh", () => {
  const commands = releasedCommands(repoRoot);
  assert.ok(commands.includes("check"));
  assert.ok(commands.includes("item"));
  assert.ok(commands.includes("log"));
});

void test("flags unpinned process tests spawning orch.py with a RELEASED command", (t) => {
  const unpinned = [
    'const orch = "skills/agent-orchestration/scripts/orch.py";',
    'spawnSync("python3", ["-I", orch, "item", "ready"], { env: { PATH: "" } });',
  ].join("\n");
  const pinned = [
    'const orch = "skills/agent-orchestration/scripts/orch.py";',
    'spawnSync("python3", ["-I", orch, "item", "ready"], { env: { _AO_HANDED_OFF: "1" } });',
  ].join("\n");
  const indirect = [
    'const orch = "skills/agent-orchestration/scripts/orch.py";',
    'const py = (cmd: string) => spawnSync("python3", ["-I", orch, cmd], { env: {} });',
    'py("log");',
  ].join("\n");
  const dir1 = makeFixture("check item log", unpinned);
  const dir2 = makeFixture("check item log", pinned);
  const dir3 = makeFixture("check item log", indirect);
  const dir4 = makeFixture("", unpinned);
  t.after(() => {
    for (const dir of [dir1, dir2, dir3, dir4]) rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(checkOraclePins(join(dir1, "engine"), dir1).length, 1);
  assert.deepEqual(checkOraclePins(join(dir2, "engine"), dir2), []);
  assert.equal(checkOraclePins(join(dir3, "engine"), dir3).length, 1);
  assert.deepEqual(checkOraclePins(join(dir4, "engine"), dir4), []);
  assert.equal(needsOraclePin(unpinned, ["select"]), false);
});

void test("repository process tests pass checkOraclePins", () => {
  assert.deepEqual(checkOraclePins(engineRoot, repoRoot), []);
});
