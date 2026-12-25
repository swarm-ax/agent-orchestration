// The scriptc-compiled binary enforces the write guard identically to Node: pre-write defers hand
// off to Python, post-write defers across every shared write helper exit 1 with an exact action
// line, and the flag resets between calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("../..", import.meta.url));
const probe = join(engine, "tooling", "write-guard-native-probe.ts");
const scriptc = join(engine, "node_modules", ".bin", "scriptc");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test(
  "the native build enforces the write guard across all shared write helpers",
  { skip: !CLANG && "clang is not on PATH, so scriptc cannot build the native probe here" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "orch-wguard-native-"));
    try {
      const binary = join(root, "wguard");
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
      const native = spawnSync(binary, [root], { encoding: "utf8", timeout: 20_000 });
      assert.equal(native.stdout, "true\n", native.stderr);
      assert.equal(native.status, 0, native.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
