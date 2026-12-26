// Verifies PR-J2a (`ReadJournal`: `readFile`/`readDir` + lstat fast path, `addCheck`, `scanLedger`)
// in a real scriptc native binary with `AO_PYTHON_CLI` stubbed to exit 97.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("../../..", import.meta.url));
const probe = join(engine, "tooling", "parity", "read-journal-native-probe.ts");
const scriptc = join(engine, "node_modules", ".bin", "scriptc");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test(
  "the native build runs ReadJournal readFile/readDir/addCheck/scanLedger",
  { skip: !CLANG && "clang is not on PATH, so scriptc cannot build the native probe here" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "orch-read-journal-native-"));
    try {
      const binary = join(root, "read-journal-probe");
      const env = {
        ...process.env,
        SCRIPTC_CHECKER_SERVER: "0",
        SCRIPTC_CODEGEN_SERVER: "0",
        SCRIPTC_STATE_DIR: join(root, "scriptc-state"),
        SCRIPTC_CACHE_DIR: join(root, "scriptc-cache"),
      };
      const build = spawnSync(
        scriptc,
        ["build", probe, "--node-islands", "off", "--strip", "--no-keep-llvm", "-o", binary],
        { encoding: "utf8", env, cwd: engine, timeout: 300_000 },
      );
      assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
      const stub = join(root, "no-python.sh");
      writeFileSync(stub, "#!/bin/sh\nexit 97\n");
      chmodSync(stub, 0o755);
      const native = spawnSync(binary, [root], {
        encoding: "utf8",
        env: { ...process.env, AO_PYTHON_CLI: stub },
        timeout: 20_000,
      });
      assert.equal(native.stdout, "true\n", native.stderr);
      assert.equal(native.status, 0, native.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
