import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const oracle = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const initial = [
  "version: 1",
  "updated: 2026-01-01T00:00:00+00:00",
  "providers:",
  "  - id: alpha",
  "    status: exhausted # keep this comment",
  "    exhausted_until: 2026-01-03T00:00:00+00:00",
  "    status_note: rate limited",
  "    unparsed: raw error",
  "",
].join("\n");

for (const state of ["ok", "low"]) {
  void test(`status alpha ${state} matches Python through the CLI without a Python bridge`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-status-activation-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const argv = ["status", "alpha", state, "--now", "2026-01-02T01:02:03+00:00"];
    function run(engine: "python" | "ts") {
      const home = join(dir, engine);
      const assets = join(home, ".config", "agent-orchestration", "assets.yaml");
      mkdirSync(dirname(assets), { recursive: true });
      writeFileSync(assets, initial);
      const python = engine === "python";
      const done = spawnSync(
        python ? "python3" : process.execPath,
        [python ? oracle : cli, ...argv],
        {
          cwd: dir,
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
          env: {
            HOME: home,
            PATH: python ? process.env.PATH : "",
            LANG: "C.UTF-8",
            PYTHONDONTWRITEBYTECODE: "1",
            AO_ENGINE: engine,
          },
        },
      );
      assert.ifError(done.error);
      return {
        code: done.status,
        stdout: done.stdout,
        stderr: done.stderr,
        assets: readFileSync(assets),
      };
    }
    const expected = run("python");
    assert.equal(expected.code, 0, expected.stderr);
    assert.equal(expected.stdout, `ok: alpha: ${state}\n`);
    const actual = run("ts");
    assert.deepEqual(
      [actual.code, actual.stdout, actual.stderr],
      [expected.code, expected.stdout, expected.stderr],
    );
    assert.deepEqual(actual.assets, expected.assets);
  });
}
