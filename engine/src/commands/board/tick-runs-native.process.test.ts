// The scriptc build never drops a usage row it cannot parse: its JSON reader stops at a nesting depth
// Python and Node pass, so the batch tick once answered `action: none` where Python switched a fast
// run. scriptc builds for the host with clang; without it on PATH the build cannot run, and the test
// is skipped.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("../../..", import.meta.url));
const probe = join(engine, "tooling", "parity", "tick-runs-native-probe.ts");
const scriptc = join(engine, "node_modules", ".bin", "scriptc");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test(
  "the native build defers on a usage row it cannot parse",
  { skip: !CLANG && "clang is not on PATH, so scriptc cannot build the native probe here" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "orch-tick-runs-native-"));
    try {
      const binary = join(root, "tick-runs");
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
      const native = spawnSync(binary, [], { encoding: "utf8", timeout: 20_000 });
      // Node reads the row and defers on its fast tier; a build whose reader stops defers on the row.
      const deferred = ["ledger row needs Python\n", "tier runs need Python\n"];
      assert.ok(deferred.includes(native.stdout), `${native.stdout}${native.stderr}`);
      assert.equal(native.status, 0, native.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
