import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const nativeEntry = fileURLToPath(new URL("./native.ts", import.meta.url));

await test("native.ts fails closed for daemon, mcp, pipe, and --rpc-worker without writes or Python", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ao-native-node-only-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const binDir = process.env.AO_TEST_NATIVE_BIN;
  for (const cmd of ["daemon", "mcp", "pipe", "--rpc-worker"]) {
    const res = spawnSync(
      binDir ?? process.execPath,
      binDir === undefined ? [nativeEntry, cmd, "--flag"] : [cmd, "--flag"],
      {
        cwd: home,
        env: { HOME: home, PATH: "", AO_ALLOW_PYTHON: "1" },
        encoding: "utf8",
      },
    );
    assert.equal(res.status, 1, `${cmd}: ${res.stderr}`);
    assert.equal(res.stdout, "");
    assert.ok(res.stderr.includes("error:"), res.stderr);
    assert.ok(res.stderr.includes(`action: run scripts/orch ${cmd}`), res.stderr);
    assert.ok(res.stderr.includes("Node 26+"), res.stderr);
  }
  assert.deepEqual(readdirSync(home), []);
});
