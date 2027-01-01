import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";

const oracle = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;

for (const entry of ["cli", "native"]) {
  await test(`${entry} answers hook help and unknown operations without Python`, () => {
    const script = new URL(`../../${entry}.ts`, import.meta.url).pathname;
    const env = {
      PATH: "/nonexistent",
      LANG: "C.UTF-8",
      PYTHON_COLORS: "1",
      AO_ALLOW_PYTHON: "0",
      AO_ENGINE: "ts",
    };
    for (const args of [
      [],
      ["--help"],
      ["-h"],
      ["unknown"],
      ["--help", "extra"],
      ["probe", "-h"],
    ]) {
      const actual = spawnSync(process.execPath, [script, "hook", ...args], {
        env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      const expected = spawnSync("python3", ["-S", oracle, "hook", ...args], {
        env: { ...env, PATH: process.env.PATH },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(actual.error);
      assert.ifError(expected.error);
      assert.deepEqual(
        [actual.status, actual.stdout, actual.stderr],
        [expected.status, expected.stdout, expected.stderr],
        args.join(" "),
      );
    }
  });
}
