// The scriptc build reads a declared policy with no field check as Node does: it once threw there, so
// every native call in a checkout with a policy went to Python as `handler failed`. scriptc builds
// for the host with clang; without it on PATH the build cannot run, and the test is skipped.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildNativeProbe } from "../../tooling/parity/native-probe.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";

const engine = fileURLToPath(new URL("../..", import.meta.url));
const probe = join(engine, "tooling", "policy-native-probe.ts");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test("the native build loads a declared policy without a field check", (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the native probe here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the native probe here");
  const root = mkdtempSync(join(tmpdir(), "orch-policy-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, "policy");
  const build = buildNativeProbe(engine, root, probe, binary);
  assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
  const native = spawnSync(binary, [], { encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS });
  assert.equal(native.stdout, "true false 0\n", native.stderr);
  assert.equal(native.status, 0, native.stderr);
});
