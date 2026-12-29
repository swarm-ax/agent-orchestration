import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { runCheck } from "../commands/ops/check.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  admitDiscovery,
  assetsProvidersHash,
  discoveryCachePath,
  readDiscoveryCache,
} from "./entry.ts";

const CLI = testCliEntry();
const NATIVE = resolve(import.meta.dirname, "../native.ts");
const PY_ORCH = resolve(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-1949-check-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeEnv(dir: string, assets: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    XDG_STATE_HOME: join(dir, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    T3CODE_THREAD_ID: "t3-1949-test",
    _AO_RELEASED: "1",
  };
  delete env.AO_ENGINE;
  return env;
}

function runCli(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [CLI, ...argv], { cwd, env, encoding: "utf8" });
}

function runPy(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): SpawnSyncReturns<string> {
  return spawnSync("python3", [PY_ORCH, ...argv], {
    cwd,
    env: { ...env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

const F1_ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - id: claude
    status: ok
    policy: normal
    aliases:
      t3: claudeAgent
  - id: codex
    status: ok
    policy: normal
`;

const F3_ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - id: claude
    status: ok
    policy: normal
    probe:
      kind: claude
  - id: codex_a
    status: ok
    policy: normal
    probe:
      kind: codex
  - id: codex_b
    status: ok
    policy: normal
    probe:
      kind: codex
`;

const OLD_DISCOVERY = {
  providers: [
    { id: "claudeAgent", canRunChildTask: true, models: ["claude-opus-5-5"] },
    { id: "codex", canRunChildTask: true, models: ["gpt-6-2-sol"] },
    { id: "grok", canRunChildTask: true, models: ["grok-4"] },
  ],
};

const NEW_DISCOVERY = {
  providers: [
    { id: "claudeAgent", canRunChildTask: true, models: ["claude-opus-5-5"] },
    { id: "codex", canRunChildTask: true, models: ["gpt-6-2-sol"] },
  ],
};

void test("F1: check --available @new.json --previous-discovery old.json is not held and emits removed-models advisory", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const oldJson = join(dir, "old.json");
    const newJson = join(dir, "new.json");
    writeFileSync(assets, F1_ASSETS, "utf8");
    writeJson(oldJson, OLD_DISCOVERY);
    writeJson(newJson, NEW_DISCOVERY);
    const env = makeEnv(dir, assets);

    const seed = runCli(["check", "--available", `@${oldJson}`], dir, env);
    assert.equal(seed.status, 0, seed.stderr || seed.stdout);

    const argv = ["check", "--available", `@${newJson}`, "--previous-discovery", oldJson];
    const pyRes = runPy(argv, dir, env);
    assert.equal(pyRes.status, 0, pyRes.stderr || pyRes.stdout);
    const pyOut = pyRes.stdout.toLowerCase();
    assert.ok(pyOut.includes("removed_models") || pyOut.includes("grok"), pyRes.stdout);

    const cliRes = runCli(argv, dir, env);
    assert.equal(
      cliRes.status,
      0,
      `expected exit 0, got ${cliRes.status}:\nstdout:\n${cliRes.stdout}\nstderr:\n${cliRes.stderr}`,
    );
    const cliOut = cliRes.stdout.toLowerCase();
    assert.ok(cliOut.includes("removed_models") || cliOut.includes("grok"), cliRes.stdout);
  });
});

void test("F2: check output never names unrouted 'orch discover' action on a default host", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const oldJson = join(dir, "old.json");
    const newJson = join(dir, "new.json");
    writeFileSync(assets, F1_ASSETS, "utf8");
    writeJson(oldJson, OLD_DISCOVERY);
    writeJson(newJson, NEW_DISCOVERY);
    const env = makeEnv(dir, assets);

    const seed = runCli(["check", "--available", `@${oldJson}`], dir, env);
    assert.equal(seed.status, 0, seed.stderr || seed.stdout);

    const cliRes = runCli(
      ["check", "--available", `@${newJson}`, "--previous-discovery", oldJson],
      dir,
      env,
    );
    const combined = `${cliRes.stdout}\n${cliRes.stderr}`;
    assert.equal(
      combined.includes("orch discover"),
      false,
      `check printed unrouted 'orch discover' action:\n${combined}`,
    );
  });
});

void test("F3: check --available @pairs.txt with subset and one sibling matches inline list and exits 0", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const fullJson = join(dir, "full.json");
    const pairsTxt = join(dir, "pairs.txt");
    writeFileSync(assets, F3_ASSETS, "utf8");
    writeJson(fullJson, {
      providers: [
        { id: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
        { id: "codex_a", canRunChildTask: true, models: ["gpt-6-2-sol"] },
        { id: "codex_b", canRunChildTask: true, models: ["gpt-6-2-sol"] },
      ],
    });
    const inlinePair = "codex_a:gpt-6-2-sol";
    writeFileSync(pairsTxt, `${inlinePair}\n`, "utf8");
    const env = makeEnv(dir, assets);

    const seed = runCli(["check", "--available", `@${fullJson}`], dir, env);
    assert.equal(seed.status, 0, seed.stderr || seed.stdout);

    const pyFile = runPy(["check", "--available", `@${pairsTxt}`], dir, env);
    const pyInline = runPy(["check", "--available", inlinePair], dir, env);
    assert.equal(pyFile.status, 0, pyFile.stderr || pyFile.stdout);
    assert.equal(pyInline.status, 0, pyInline.stderr || pyInline.stdout);
    assert.equal(pyFile.stdout, pyInline.stdout);

    const cliInline = runCli(["check", "--available", inlinePair], dir, env);
    assert.equal(cliInline.status, 0, cliInline.stderr || cliInline.stdout);

    const cliFile = runCli(["check", "--available", `@${pairsTxt}`], dir, env);
    assert.equal(
      cliFile.status,
      0,
      `expected exit 0, got ${cliFile.status}:\nstdout:\n${cliFile.stdout}\nstderr:\n${cliFile.stderr}`,
    );
    assert.equal(cliFile.stdout, cliInline.stdout);
    assert.ok(cliFile.stderr.startsWith("note: skipped saving discovery cache"), cliFile.stderr);
    assert.equal(cliFile.stderr.includes("rerun check without --available"), false);
  });
});

void test("B2b: runCheck does not write the discovery cache before returning", () => {
  withTemp((dir) => {
    const assetsPath = join(dir, "assets.yaml");
    const capPath = join(dir, "cap.json");
    writeFileSync(assetsPath, F1_ASSETS, "utf8");
    writeJson(capPath, NEW_DISCOVERY);
    const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state"), T3CODE_THREAD_ID: "t3-b2b" };
    const cachePath = discoveryCachePath({ harness: "t3", env });

    const res = runCheck(["--assets", assetsPath, "--available", `@${capPath}`], {
      cwd: dir,
      env,
    });
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0);
    assert.equal(readDiscoveryCache(cachePath), undefined);
  });
});

void test("B2b e2e: cli.ts check --available @disc.json saves cache under hybrid, ts, and _AO_RELEASED=1, not unset/python", () => {
  for (const [label, engine, released] of [
    ["unset", undefined, false],
    ["python", "python", true],
    ["released", undefined, true],
    ["hybrid", "hybrid", false],
    ["ts", "ts", false],
  ] as const) {
    withTemp((dir) => {
      const assets = join(dir, "assets.yaml");
      const disc = join(dir, "disc.json");
      writeFileSync(assets, F1_ASSETS, "utf8");
      writeJson(disc, NEW_DISCOVERY);
      const env = makeEnv(dir, assets);
      if (!released) delete env._AO_RELEASED;
      if (engine !== undefined) env.AO_ENGINE = engine;
      const cachePath = discoveryCachePath({ harness: "t3", env });

      const res = runCli(["check", "--available", `@${disc}`], dir, env);
      assert.equal(res.status, 0, `${label}: ${res.stderr || res.stdout}`);
      const saved = readDiscoveryCache(cachePath);
      if (engine === "hybrid" || engine === "ts" || (engine === undefined && released)) {
        assert.ok(saved !== undefined, `${label}: expected discovery cache at ${cachePath}`);
        assert.deepEqual(saved.pairs, ["claudeAgent:claude-opus-5-5", "codex:gpt-6-2-sol"]);
        assert.equal(
          saved.assets_providers_hash,
          assetsProvidersHash(parseYaml(F1_ASSETS) as YamlMap),
        );
      } else {
        assert.equal(saved, undefined, `${label}: expected no cache under ${label} engine`);
      }
    });
  }
});

void test("R1-F1: failed check (--bogus, -- x, invalid --assets, bad --catalog) never writes or overwrites cache", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const badAssets = join(dir, "bad-assets.yaml");
    const oldDisc = join(dir, "old.json");
    const newDisc = join(dir, "new.json");
    writeFileSync(assets, F1_ASSETS, "utf8");
    writeFileSync(badAssets, "version: 1\nproviders:\n  - policy: nope\n", "utf8");
    writeJson(oldDisc, OLD_DISCOVERY);
    writeJson(newDisc, NEW_DISCOVERY);
    const env = makeEnv(dir, assets);
    env.AO_ENGINE = "ts";
    const cachePath = discoveryCachePath({ harness: "t3", env });

    const seed = runCli(["check", "--available", `@${oldDisc}`], dir, env);
    assert.equal(seed.status, 0, seed.stderr || seed.stdout);
    const before = readDiscoveryCache(cachePath);
    assert.ok(before !== undefined);

    for (const [name, argv] of [
      ["bogus flag", ["check", "--available", `@${newDisc}`, "--bogus"]],
      ["extra positional", ["check", "--available", `@${newDisc}`, "--", "x"]],
      ["invalid assets", ["check", "--assets", badAssets, "--available", `@${newDisc}`]],
      [
        "missing catalog",
        ["check", "--catalog", join(dir, "nope.yaml"), "--available", `@${newDisc}`],
      ],
    ] as const) {
      const res = runCli(argv, dir, env);
      assert.notEqual(res.status, 0, `${name}: expected non-zero exit`);
      assert.deepEqual(readDiscoveryCache(cachePath), before, `${name}: cache must not change`);
    }
  });
});

void test("R1-F2: CLI emits note: for missing/unreadable explicit --assets on probe --available @file.json", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const disc = join(dir, "disc.json");
    writeFileSync(assets, F1_ASSETS, "utf8");
    writeJson(disc, NEW_DISCOVERY);
    const env = makeEnv(dir, assets);
    env.AO_ENGINE = "ts";
    const cachePath = discoveryCachePath({ harness: "t3", env });

    const res = runCli(
      ["probe", "--assets", join(dir, "missing.yaml"), "--available", `@${disc}`],
      dir,
      env,
    );
    assert.ok(res.stderr.includes("note: skipped saving discovery cache"), res.stderr);
    assert.equal(res.stderr.includes("rerun probe without --available"), false);
    assert.equal(readDiscoveryCache(cachePath), undefined);
  });
});

void test("R1-F3: every skipped save prints a note: (>1MiB, malformed provider, undetectable harness, NaN)", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const disc = join(dir, "disc.json");
    writeFileSync(assets, F1_ASSETS, "utf8");
    writeJson(disc, NEW_DISCOVERY);

    const bigFile = join(dir, "big.json");
    writeFileSync(
      bigFile,
      `{"providers":[{"id":"claude","canRunChildTask":true,"models":["${"a".repeat(1_050_000)}"]}]}\n`,
      "utf8",
    );
    const badProv = join(dir, "bad-prov.json");
    writeJson(badProv, { providers: ["not-an-object"] });
    const nanFile = join(dir, "nan.json");
    writeFileSync(
      nanFile,
      '{"providers":[{"id":"claude","canRunChildTask":true,"models":["m1"],"extra":NaN}]}\n',
      "utf8",
    );

    const env = makeEnv(dir, assets);
    const noHarnessEnv: NodeJS.ProcessEnv = {
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
    };

    for (const [label, file, useEnv] of [
      ["over 1 MiB", bigFile, env],
      ["malformed provider", badProv, env],
      ["NaN payload", nanFile, env],
      ["undetectable harness", disc, noHarnessEnv],
    ] as const) {
      const res = admitDiscovery({
        command: "check",
        argv: ["--available", `@${file}`],
        env: useEnv,
        cwd: dir,
      });
      assert.equal(res.kind, "admitted", label);
      assert.ok(
        (res.offlineNote ?? "").startsWith("note: skipped saving discovery cache"),
        `${label}: got ${JSON.stringify(res.offlineNote)}`,
      );
      assert.equal((res.offlineNote ?? "").includes("rerun check without --available"), false);
    }
  });
});

void test("R2-1: check --available @pairs.txt with stderr=/dev/full exits 0 on cli.ts and native.ts", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const pairsTxt = join(dir, "pairs.txt");
    writeFileSync(assets, F1_ASSETS, "utf8");
    writeFileSync(pairsTxt, "claudeAgent:claude-opus-5-5\n", "utf8");
    const env = makeEnv(dir, assets);
    env.AO_ENGINE = "ts";

    for (const [label, entry] of [
      ["cli.ts", CLI],
      ["native.ts", NATIVE],
    ] as const) {
      const fullFd = openSync("/dev/full", "w");
      try {
        const res = spawnSync(process.execPath, [entry, "check", "--available", `@${pairsTxt}`], {
          cwd: dir,
          env,
          stdio: ["ignore", "pipe", fullFd],
          encoding: "utf8",
        });
        assert.equal(res.status, 0, `${label}: expected exit 0, got ${res.status}\n${res.stdout}`);
      } finally {
        closeSync(fullFd);
      }
    }
  });
});
