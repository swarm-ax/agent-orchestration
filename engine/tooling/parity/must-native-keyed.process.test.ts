import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { KEYED_CASES, keyedRunsNative, keyedSharesPython } from "./must-native-keyed.ts";

const dir = mkdtempSync(join(tmpdir(), "must-native-keyed-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const fallsBack = 'exec python3 -I "$AO_PYTHON_CLI" "$@"';
const nativeEntry = fileURLToPath(new URL("../../src/native.ts", import.meta.url));

function binary(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

void test("native entry satisfies the positive keyed SQLite proof without Python", async () => {
  assert.deepEqual(
    KEYED_CASES.map(([command]) => command),
    ["log", "item", "operator-turn"],
  );
  const wrapper = binary("native-entry", `exec "${process.execPath}" "${nativeEntry}" "$@"`);
  assert.deepEqual(await keyedRunsNative(wrapper), []);
});

void test("a binary that falls back to Python or skips the SQLite store fails the native proof", async () => {
  const fallbackProblems = await keyedRunsNative(binary("fallback", fallsBack));
  assert.ok(fallbackProblems.length > 0);
  assert.match(fallbackProblems.join("\n"), /differed|SQLite store/u);

  const locklessProblems = await keyedRunsNative(binary("lockless", "echo recorded"));
  assert.ok(locklessProblems.length > 0);
  assert.match(locklessProblems.join("\n"), /differed|SQLite store/u);
});

// The receipt lock is flock(1), which only Linux has; without it the bundle defers to Python.
const linux = { skip: process.platform !== "linux" };

void test("the built Node bundle shares Python's receipt lock and store", linux, async () => {
  const bundle = join(dir, "agent-orchestration-node.mjs");
  const build = fileURLToPath(new URL("../build-node-bundle.ts", import.meta.url));
  execFileSync(process.execPath, [build, bundle], {
    env: {
      ...process.env,
      AO_BUILD_ENGINE_VERSION: "0.0.1",
      AO_BUILD_SOURCE_TREE: "a".repeat(40),
    },
    stdio: "pipe",
  });
  const wrapper = binary("bundle", `exec "${process.execPath}" "${bundle}" "$@"`);
  assert.deepEqual(await keyedSharesPython(wrapper), []);
});

void test("an engine without Python's receipts fails the shared-receipt proof", linux, async () => {
  const problems = await keyedSharesPython(binary("lockless-bundle", "echo recorded"));
  assert.match(problems.join("\n"), /did not wait for the held receipt lock|did not replay/u);
});
