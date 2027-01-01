// The scriptc build decides a deeply nested ledger line as Python's decoder would: its own JSON
// reader stops at a depth Python and Node pass, so the batch tick once answered `action: none` where
// Python switched a fast run, and every build skipped a line on which Python raises RecursionError.
// scriptc builds for the host with clang; without it on PATH the build cannot run, and the test is
// skipped.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildNativeProbe } from "../../../tooling/parity/native-probe.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";

const engine = fileURLToPath(new URL("../../..", import.meta.url));
const probe = join(engine, "tooling", "parity", "tick-runs-native-probe.ts");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test("the native build defers on ledger lines nested too deep to decide", (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the native probe here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the native probe here");
  const root = mkdtempSync(join(tmpdir(), "orch-tick-runs-native-"));
  try {
    const binary = join(root, "tick-runs");
    const build = buildNativeProbe(engine, root, probe, binary);
    assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
    const native = spawnSync(binary, [], { encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS });
    const deep = "JSON nests too deep to decide Python's RecursionError\n";
    assert.equal(native.stdout, deep.repeat(2), native.stderr);
    assert.equal(native.status, 0, native.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
