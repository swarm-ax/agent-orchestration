import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { assertReviewRoundWithoutPython } from "../../tooling/test-review-round.ts";

const nativeEntry = fileURLToPath(new URL("../native.ts", import.meta.url));
const nativeBin = process.env.AO_TEST_NATIVE_BIN;

function withPythonStub(fn: (env: NodeJS.ProcessEnv, logPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-native-allow-python-"));
  const binDir = join(dir, "bin");
  const homeDir = join(dir, "home");
  const logPath = join(dir, "python-invoked.log");
  try {
    mkdirSync(binDir);
    mkdirSync(homeDir);
    const script = `#!/bin/sh\nprintf '%s %s\\n' "$0" "$*" >> ${JSON.stringify(logPath)}\nexit 99\n`;
    for (const name of ["python3", "python"]) {
      const target = join(binDir, name);
      writeFileSync(target, script, "utf8");
      chmodSync(target, 0o755);
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    };
    delete env.AO_ENGINE;
    delete env.AO_ALLOW_PYTHON;
    delete env.AO_ASSETS_PATH;
    delete env.AGENT_ORCHESTRATION_ASSETS;
    delete env.AO_PYTHON_CLI;
    fn(env, logPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertRefusesWithoutPython(file: string, lead: readonly string[]): void {
  withPythonStub((baseEnv, logPath) => {
    const env = { ...baseEnv, AO_ALLOW_PYTHON: "0" };

    assertReviewRoundWithoutPython(file, lead, env, logPath);

    const unported = spawnSync(file, [...lead, "not-a-ported-command"], {
      env,
      encoding: "utf8",
    });
    assert.equal(unported.status, 1, unported.stderr);
    assert.equal(unported.stderr, "error: command not ported\n");
    assert.equal(existsSync(logPath), false, "python stub must not run on unported command");

    const forcedPython = spawnSync(file, [...lead, "classify", "--size", "1"], {
      env: { ...env, AO_ENGINE: "python" },
      encoding: "utf8",
    });
    assert.equal(forcedPython.status, 1, forcedPython.stderr);
    assert.equal(forcedPython.stderr, "error: Python is unavailable in this release\n");
    assert.equal(existsSync(logPath), false, "python stub must not run when AO_ENGINE=python");
  });
}

function assertPreservesPythonFallback(file: string, lead: readonly string[]): void {
  for (const label of ["unset", "1"] as const) {
    withPythonStub((baseEnv, logPath) => {
      const env = label === "unset" ? baseEnv : { ...baseEnv, AO_ALLOW_PYTHON: "1" };
      const result = spawnSync(file, [...lead, "not-a-ported-command"], {
        env,
        encoding: "utf8",
      });
      assert.equal(result.status, 99, `${label}: ${result.stderr}`);
      assert.equal(existsSync(logPath), true, `${label}: python stub should have been invoked`);
    });
  }
}

function assertKeyedWithoutPython(file: string, lead: readonly string[]): void {
  withPythonStub((baseEnv, logPath) => {
    const home = baseEnv.HOME ?? "";
    const state = join(home, ".config", "agent-orchestration");
    mkdirSync(state, { mode: 0o700, recursive: true });
    writeFileSync(
      join(state, "assets.yaml"),
      "schema_version: 2\npreferences: {}\nproviders: {}\n",
      {
        mode: 0o600,
      },
    );
    const env = { ...baseEnv, AO_ALLOW_PYTHON: "0", AO_HOST_ID: "native-test-host" };
    const args = [
      "log",
      "--event",
      "friction",
      "--ref",
      "item-7",
      "--note",
      "one line",
      "--repo",
      "orchard",
      "--idempotency-key",
      "k1",
    ];
    const first = spawnSync(file, [...lead, ...args], { env, encoding: "utf8" });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(existsSync(logPath), false, "python stub must not run on keyed native call");
    const store = join(state, ".idempotency");
    const ledger = join(state, "ledger.jsonl");
    assert.equal(statSync(store).isFile(), true);
    assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 1);

    const replay = spawnSync(file, [...lead, ...args], { env, encoding: "utf8" });
    assert.equal(replay.status, 0, replay.stdout + replay.stderr);
    assert.equal(replay.stdout, first.stdout);
    assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 1);

    const conflict = spawnSync(
      file,
      [...lead, ...args.map((a) => (a === "one line" ? "other line" : a))],
      { env, encoding: "utf8" },
    );
    assert.equal(conflict.status, 1);
    assert.ok(conflict.stdout.startsWith("action: reuse the original command"), conflict.stdout);
    assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 1);

    const flockPin = spawnSync(file, [...lead, ...args], {
      env: { ...env, AO_IDEMPOTENCY_BACKEND: "file-flock" },
      encoding: "utf8",
    });
    assert.equal(flockPin.status, 1);
    assert.ok(flockPin.stdout.includes("unset AO_IDEMPOTENCY_BACKEND"), flockPin.stdout);

    const badPin = spawnSync(file, [...lead, ...args], {
      env: { ...env, AO_IDEMPOTENCY_BACKEND: "bogus" },
      encoding: "utf8",
    });
    assert.equal(badPin.status, 1);
    assert.ok(badPin.stdout.includes("set AO_IDEMPOTENCY_BACKEND to"), badPin.stdout);
    assert.equal(existsSync(logPath), false);

    const flockFallback = spawnSync(file, [...lead, ...args], {
      env: { ...baseEnv, AO_ENGINE: "ts", AO_IDEMPOTENCY_BACKEND: "file-flock" },
      encoding: "utf8",
    });
    assert.equal(flockFallback.status, 99, flockFallback.stderr);
    assert.equal(existsSync(logPath), true);
  });
}

await test("native.ts honors AO_ALLOW_PYTHON=0 for deferred, unported, and AO_ENGINE=python", () => {
  assertRefusesWithoutPython(process.execPath, [nativeEntry]);
  assertKeyedWithoutPython(process.execPath, [nativeEntry]);
});

await test("native.ts preserves Python fallback when AO_ALLOW_PYTHON is unset or 1", () => {
  assertPreservesPythonFallback(process.execPath, [nativeEntry]);
});

await test("native-safe: AO_ALLOW_PYTHON=0 refuses without invoking python and preserves fallback otherwise", (t) => {
  // capability: AO_TEST_NATIVE_BIN is unset
  if (nativeBin === undefined) return t.skip("AO_TEST_NATIVE_BIN is unset");
  assertRefusesWithoutPython(nativeBin, []);
  assertKeyedWithoutPython(nativeBin, []);
  assertPreservesPythonFallback(nativeBin, []);
});
