import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkOraclePins, needsOraclePin, releasedCommands } from "./oracle-pin-guard.ts";

const engineRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const RELEASED = ["check", "item", "log"];
const ORCH_DECL = 'const orch = "skills/agent-orchestration/scripts/orch.py";';

function makeFixture(
  launcherLine: string,
  testBody: string,
  dirPrefix = "engine/src",
  fileName = "sample.process.test.ts",
): string {
  const dir = mkdtempSync(join(tmpdir(), "oracle-pin-guard-"));
  mkdirSync(join(dir, "skills/agent-orchestration/scripts"), { recursive: true });
  mkdirSync(join(dir, dirPrefix), { recursive: true });
  writeFileSync(
    join(dir, "skills/agent-orchestration/scripts/orch-launcher.sh"),
    `#!/bin/sh\n${launcherLine}\n`,
  );
  writeFileSync(join(dir, dirPrefix, fileName), testBody);
  return dir;
}

void test("releasedCommands reads RELEASED and fails closed when missing or malformed", (t) => {
  const commands = releasedCommands(repoRoot);
  assert.ok(commands.includes("check"));
  assert.ok(commands.includes("item"));
  assert.ok(commands.includes("log"));
  const emptyDir = makeFixture("RELEASED=''", "");
  const doubleQuoted = makeFixture('RELEASED="check"', "");
  const indented = makeFixture("  RELEASED='check'", "");
  const missing = makeFixture("OTHER='check'", "");
  t.after(() => {
    for (const dir of [emptyDir, doubleQuoted, indented, missing])
      rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(releasedCommands(emptyDir), []);
  for (const bad of [doubleQuoted, indented, missing]) {
    assert.throws(() => releasedCommands(bad), /RELEASED/u);
    assert.throws(() => checkOraclePins(join(bad, "engine"), bad), /RELEASED/u);
  }
});

void test("flags unpinned process tests in src and tooling without tripping git or kind FPs", (t) => {
  const unpinned = `${ORCH_DECL}\nspawnSync("python3", ["-I", orch, "item", "ready"], { env: { PATH: "" } });`;
  const pinned = `${ORCH_DECL}\nspawnSync("python3", ["-I", orch, "item", "ready"], { env: { _AO_HANDED_OFF: "1" } });`;
  const indirect = `${ORCH_DECL}\nconst py = (cmd: string) => spawnSync("python3", ["-I", orch, cmd], { env: {} });\npy("log");`;
  const gitFalsePositive = [
    ORCH_DECL,
    'spawnSync("git", ["log", "-n", "1"]);',
    'spawnSync("python3", ["-I", orch, "select"], { env: {} });',
  ].join("\n");
  const kindFalsePositive = [
    ORCH_DECL,
    'const run = (cmd: string) => spawnSync("python3", ["-I", orch, cmd], { env: {} });',
    'const spec = { kind: "check" };',
    'run("select");',
  ].join("\n");
  const dirSrc = makeFixture("RELEASED='check item log'", unpinned, "engine/src");
  const dirPerf = makeFixture(
    "RELEASED='check item log'",
    unpinned,
    "engine/src",
    "sample.perf.test.ts",
  );
  const dirTooling = makeFixture("RELEASED='check item log'", unpinned, "engine/tooling");
  const dirPinned = makeFixture("RELEASED='check item log'", pinned, "engine/src");
  const dirIndirect = makeFixture("RELEASED='check item log'", indirect, "engine/src");
  const dirEmpty = makeFixture("RELEASED=''", unpinned, "engine/src");
  t.after(() => {
    for (const dir of [dirSrc, dirPerf, dirTooling, dirPinned, dirIndirect, dirEmpty])
      rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(checkOraclePins(join(dirSrc, "engine"), dirSrc).length, 1);
  assert.equal(checkOraclePins(join(dirPerf, "engine"), dirPerf).length, 1);
  assert.equal(checkOraclePins(join(dirTooling, "engine"), dirTooling).length, 1);
  assert.deepEqual(checkOraclePins(join(dirPinned, "engine"), dirPinned), []);
  assert.equal(checkOraclePins(join(dirIndirect, "engine"), dirIndirect).length, 1);
  assert.deepEqual(checkOraclePins(join(dirEmpty, "engine"), dirEmpty), []);
  assert.equal(needsOraclePin(unpinned, ["select"]), false);
  assert.equal(needsOraclePin(gitFalsePositive, RELEASED), false);
  assert.equal(needsOraclePin(kindFalsePositive, RELEASED), false);
});

void test("documents the six known heuristic gaps that currently go undetected", () => {
  const gaps: [string, string][] = [
    [
      "sh -c template string",
      `${ORCH_DECL}\nspawnSync("sh", ["-c", \`python3 \${orch} item ready\`]);`,
    ],
    ["execSync", `${ORCH_DECL}\nexecSync(\`python3 \${orch} log --event select\`);`],
    ["command in const", `${ORCH_DECL}\nconst cmd = "item";\nspawnSync("python3", [orch, cmd]);`],
    [
      "command as 2nd arg of helper",
      `${ORCH_DECL}\nconst run = (_n: string, cmd: string) => spawnSync("python3", [orch, cmd]);\nrun("case", "item");`,
    ],
    [
      "join(scripts, orch.py)",
      'const orch = join(scripts, "orch.py");\nspawnSync("python3", [orch, "item"]);',
    ],
    [
      "command >240 chars from spawn",
      `${ORCH_DECL}\nspawnSync("python3", ["-I", orch, ${`"${"a".repeat(250)}"`}, "item"]);`,
    ],
  ];
  for (const [label, sample] of gaps) {
    assert.equal(needsOraclePin(sample, RELEASED), false, `known gap changed: ${label}`);
  }
});

void test("repository process tests pass checkOraclePins", () => {
  assert.deepEqual(checkOraclePins(engineRoot, repoRoot), []);
});
