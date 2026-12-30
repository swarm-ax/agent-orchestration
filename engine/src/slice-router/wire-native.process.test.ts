import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  readdirSync,
  readFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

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

    const invalid = spawnSync(file, [...lead, "review-round", "--definitely-not-a-flag"], {
      env,
      encoding: "utf8",
    });
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.ok(
      invalid.stderr.startsWith("error: invalid arguments for orch review-round\n"),
      invalid.stderr,
    );
    assert.equal(existsSync(logPath), false, "python stub must not run on invalid arguments");

    const deferred = spawnSync(file, [...lead, "review-round", "--ref", "item-1", "--land"], {
      env,
      encoding: "utf8",
    });
    assert.equal(deferred.status, 1, deferred.stderr);
    assert.ok(
      deferred.stderr.startsWith("error: ") &&
        deferred.stderr.includes(
          "\naction: this orch review-round call is not ported to the engine;",
        ),
      deferred.stderr,
    );
    assert.equal(existsSync(logPath), false, "python stub must not run on deferred command");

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

await test("native selection refusals never invoke Python or leave a ledger, receipt or lock", () => {
  withPythonStub((baseEnv, logPath) => {
    const home = baseEnv.HOME as string;
    const work = join(home, "inputs");
    mkdirSync(work);
    const assets = join(work, "assets.yaml");
    const catalog = join(work, "catalog.local.yaml");
    const files = () => readdirSync(work).map((name) => [name, readFileSync(join(work, name))]);
    for (const [args, config, local, reason, action] of [
      [
        ["check"],
        "",
        "models: [5]",
        "a catalog model is not a mapping",
        "fix the field in catalog.yaml or catalog.local.yaml and retry",
      ],
      [
        [
          "land-check",
          "--ref",
          "demo",
          "--risk",
          "low",
          "--ledger",
          join(work, "ledger.jsonl"),
          "--write-receipt",
          join(work, "receipt"),
        ],
        "providers: [{id: a}, {id: A}]",
        "",
        "duplicate provider ID A",
        "merge the provider entries in assets.yaml and keep the most restrictive quota state",
      ],
    ] as const) {
      writeFileSync(assets, config);
      writeFileSync(catalog, local);
      const before = files();
      const run = spawnSync(process.execPath, [nativeEntry, ...args, "--assets", assets], {
        env: { ...baseEnv, AO_ALLOW_PYTHON: "0", AO_NO_DAEMON: "1" },
        encoding: "utf8",
      });
      assert.equal(run.status, 1, run.stderr);
      assert.equal(run.stdout, "");
      assert.equal(run.stderr, `error: reviewer selection: ${reason}\naction: ${action}\n`);
      assert.equal(existsSync(logPath), false);
      assert.deepEqual(files(), before);
    }
  });
});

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

await test("native.ts honors AO_ALLOW_PYTHON=0 for deferred, unported, and AO_ENGINE=python", () => {
  assertRefusesWithoutPython(process.execPath, [nativeEntry]);
});

await test("native.ts preserves Python fallback when AO_ALLOW_PYTHON is unset or 1", () => {
  assertPreservesPythonFallback(process.execPath, [nativeEntry]);
});

await test("native-safe: AO_ALLOW_PYTHON=0 refuses without invoking python and preserves fallback otherwise", (t) => {
  // capability: AO_TEST_NATIVE_BIN is unset
  if (nativeBin === undefined) return t.skip("AO_TEST_NATIVE_BIN is unset");
  assertRefusesWithoutPython(nativeBin, []);
  assertPreservesPythonFallback(nativeBin, []);
});
