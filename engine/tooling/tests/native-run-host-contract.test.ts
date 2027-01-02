import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import { extractNativeTests } from "../native-source-selection.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const workflowPath = resolve(repoRoot, ".github/workflows/native-engine.yml");
const runTestsPath = resolve(repoRoot, "engine/tooling/run-tests.ts");

const REQUIRED_RUNNER_HOST_PATHS = [
  "engine/tooling/run-tests.ts",
  "engine/tooling/run-test-files.ts",
  "engine/tooling/test-timing/cpu-hook.ts",
  "engine/tooling/test-timing/cpu-advisory.ts",
] as const;

function parseRunHostPaths(workflowYaml: string): {
  nativeBuildPaths: Set<string>;
  runHostPaths: Set<string>;
} {
  const changesStep = workflowYaml.split("id: changes\n", 1 + 1)[1]?.split("\n\n", 1)[0];
  assert.ok(changesStep !== undefined, "native-engine.yml missing id: changes step");
  const nativeBuildMatch = /native_build=\(\n([\s\S]*?)\n\s*\)\n/u.exec(changesStep);
  assert.ok(nativeBuildMatch?.[1] !== undefined, "native-engine.yml missing native_build array");
  const nativeBuildPaths = new Set(
    [...nativeBuildMatch[1].matchAll(/'([^']+)'/gu)].map((m) => m[1] ?? ""),
  );

  const hostBlock = changesStep
    .split('HEAD -- "${native_build[@]}"; then\n', 2)[1]
    ?.split("exit 0", 1)[0];
  assert.ok(hostBlock !== undefined, "native-engine.yml missing PR run_host block");
  const diffMatch =
    /if git diff --quiet --no-renames "\$CANDIDATE_BASE" HEAD -- ([\s\S]*?); then/u.exec(hostBlock);
  assert.ok(diffMatch?.[1] !== undefined, "native-engine.yml missing run_host git diff path list");
  const tokens = diffMatch[1]
    .replaceAll("\\\n", " ")
    .trim()
    .split(/\s+/u)
    .map((token) => token.replaceAll(/^['"]|['"]$/gu, ""))
    .filter((token) => token !== "");
  return { nativeBuildPaths, runHostPaths: new Set(tokens) };
}

function missingRunHostPaths(workflowYaml: string, requiredPaths: readonly string[]): string[] {
  const { runHostPaths } = parseRunHostPaths(workflowYaml);
  return requiredPaths.filter((path) => !runHostPaths.has(path));
}

void test("contract helper detects missing NATIVE_TESTS and run-tests.ts entries", () => {
  const workflowYaml = readFileSync(workflowPath, "utf8");
  const missingSyntheticNative = missingRunHostPaths(workflowYaml, [
    "engine/src/synthetic-unlisted-native.process.test.ts",
  ]);
  assert.deepEqual(missingSyntheticNative, [
    "engine/src/synthetic-unlisted-native.process.test.ts",
  ]);

  const strippedWorkflow = workflowYaml.replaceAll("engine/tooling/run-tests.ts", "");
  assert.deepEqual(missingRunHostPaths(strippedWorkflow, ["engine/tooling/run-tests.ts"]), [
    "engine/tooling/run-tests.ts",
  ]);
});

void test("native-engine.yml run_host list stays in sync with run-tests.ts, runner files, and all NATIVE_TESTS without touching native_build", () => {
  const workflowYaml = readFileSync(workflowPath, "utf8");
  const runTestsSource = readFileSync(runTestsPath, "utf8");
  const nativeTests = extractNativeTests(runTestsSource);
  assert.ok(nativeTests.length > 0, "expected non-empty NATIVE_TESTS");

  const required = [...REQUIRED_RUNNER_HOST_PATHS, ...nativeTests];
  const missing = missingRunHostPaths(workflowYaml, required);
  assert.deepEqual(
    missing,
    [],
    `Add missing paths to .github/workflows/native-engine.yml run_host diff list (not native_build): ${missing.join(", ")}`,
  );

  const { nativeBuildPaths } = parseRunHostPaths(workflowYaml);
  const leakedToNativeBuild = required.filter((path) => nativeBuildPaths.has(path));
  assert.deepEqual(
    leakedToNativeBuild,
    [],
    `Host-only test/runner paths must stay out of native_build so cross-builds and cache keys stay untouched: ${leakedToNativeBuild.join(", ")}`,
  );
});
