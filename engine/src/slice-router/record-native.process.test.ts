// The record's privacy barrier in a real scriptc native binary: interpolated values never land.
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
const probe = join(engine, "tooling", "parity", "record-reason-native-probe.ts");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test("the native build records an interpolated defer reason as other", (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the native probe here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the native probe here");
  const root = mkdtempSync(join(tmpdir(), "orch-record-native-"));
  try {
    const binary = join(root, "record-probe");
    const build = buildNativeProbe(engine, root, probe, binary);
    assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
    const native = spawnSync(binary, [root], {
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(native.stdout, "true\n", native.stderr);
    assert.equal(native.status, 0, native.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
