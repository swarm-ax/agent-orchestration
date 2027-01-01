// Exercises the real Git oracle and its filesystem-only verification in a native binary.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildNativeProbe } from "../../../tooling/parity/native-probe.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";

const engine = fileURLToPath(new URL("../../..", import.meta.url));
const probe = join(engine, "tooling", "parity", "git-watch-native-probe.ts");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test("the native build runs watchPlainGit with no Git calls during verification", (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the native probe here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the native probe here");
  const root = mkdtempSync(join(tmpdir(), "orch-git-watch-native-"));
  try {
    const binary = join(root, "git-watch-probe");
    const build = buildNativeProbe(engine, root, probe, binary);
    assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
    const stub = join(root, "no-python.sh");
    writeFileSync(stub, "#!/bin/sh\nexit 97\n");
    chmodSync(stub, 0o755);
    const native = spawnSync(binary, [root], {
      encoding: "utf8",
      env: { ...process.env, AO_PYTHON_CLI: stub },
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(native.stdout, "true\n", native.stderr);
    assert.equal(native.status, 0, native.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
