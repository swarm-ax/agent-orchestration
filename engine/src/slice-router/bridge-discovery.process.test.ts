import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  buildDiscoveryCache,
  discoveryCachePath,
  readDiscoveryCache,
  writeDiscoveryCache,
} from "../host/entry.ts";
import { prepareBridgeArgv } from "./bridge-discovery.ts";

const CLI = resolve(import.meta.dirname, "../cli.ts");
const PY_ORCH = resolve(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "bridge-disc-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeMinimalAssets(path: string, extra = ""): YamlMap {
  const src = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - id: claude
    status: ok
    policy: normal
  - id: codex
    status: ok
    policy: normal
${extra}`;
  writeFileSync(path, src, "utf8");
  return parseYaml(src) as YamlMap;
}

void test("select without --available reads cache and matches Python @cache differentially", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const assetsMap = writeMinimalAssets(assets);
    const env = {
      ...process.env,
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      T3CODE_THREAD_ID: "t-1",
      AO_ENGINE: "ts",
    };

    const miss = spawnSync(
      process.execPath,
      [CLI, "select", "--complexity", "standard", "--risk", "low"],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(miss.status, 1);
    assert.equal(
      miss.stdout,
      "action: refresh t3 discovery once (save discovery output and run scripts/orch discover --harness t3 --from <file>), then rerun\n",
    );

    const cachePath = discoveryCachePath({ harness: "t3", env });
    writeDiscoveryCache(
      cachePath,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: assetsMap,
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );

    const tsRes = spawnSync(
      process.execPath,
      [CLI, "select", "--complexity", "standard", "--risk", "low"],
      { cwd: dir, env, encoding: "utf8" },
    );
    const pyRes = spawnSync(
      "python3",
      [
        PY_ORCH,
        "select",
        "--available",
        `@${cachePath}`,
        "--complexity",
        "standard",
        "--risk",
        "low",
      ],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(tsRes.status, pyRes.status, tsRes.stderr);
    assert.equal(tsRes.stdout, pyRes.stdout);

    const partial = spawnSync(
      process.execPath,
      [
        CLI,
        "select",
        "--available",
        "codex:gpt-6-2-sol",
        "--complexity",
        "standard",
        "--risk",
        "low",
      ],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(partial.status, 1);
    assert.ok(partial.stdout.includes("omitted active t3 discovery pool(s): claude"));
    assert.ok(partial.stdout.includes("action: rerun without --available"));
  });
});

void test("bridge injects --available @cache for hybrid/ts and stays inert under default python", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const assetsMap = writeMinimalAssets(assets);
    const baseEnv = {
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      T3CODE_THREAD_ID: "t-1",
    };
    const cachePath = discoveryCachePath({ harness: "t3", env: baseEnv });
    writeDiscoveryCache(
      cachePath,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: assetsMap,
        providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
      }),
    );

    const pyDefault = prepareBridgeArgv(["escalate", "--ref", "item-1"], {
      env: baseEnv,
      cwd: dir,
    });
    assert.deepEqual(pyDefault, { status: "run", argv: ["escalate", "--ref", "item-1"] });

    const hybrid = prepareBridgeArgv(["escalate", "--ref", "item-1"], {
      env: { ...baseEnv, AO_ENGINE: "hybrid" },
      cwd: dir,
    });
    assert.deepEqual(hybrid, {
      status: "run",
      argv: ["escalate", "--ref", "item-1", "--available", `@${cachePath}`],
    });
  });
});

void test("clean sandbox with inline --available matches Python identically", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    writeMinimalAssets(assets);
    const env = {
      ...process.env,
      HOME: dir,
      XDG_STATE_HOME: join(dir, "clean-state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      AO_ENGINE: "ts",
    };
    const args = [
      "select",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--complexity",
      "standard",
      "--risk",
      "low",
    ];
    const tsRes = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8" });
    const pyRes = spawnSync("python3", [PY_ORCH, ...args], { cwd: dir, env, encoding: "utf8" });
    assert.equal(tsRes.status, pyRes.status, tsRes.stderr);
    assert.equal(tsRes.stdout, pyRes.stdout);
  });
});

void test("probe --available @file auto-saves cache under hybrid and rejects sibling omission", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    writeFileSync(
      assets,
      `version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
`,
      "utf8",
    );
    const env = {
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      T3CODE_THREAD_ID: "t-1",
      AO_ENGINE: "hybrid",
    };
    const goodFile = join(dir, "good.json");
    writeFileSync(
      goodFile,
      JSON.stringify({
        providers: [
          { providerInstanceId: "pool_alpha_1", canRunChildTask: true, models: ["m1"] },
          { providerInstanceId: "pool_alpha_2", canRunChildTask: true, models: ["m2"] },
        ],
      }),
      "utf8",
    );
    const cachePath = discoveryCachePath({ harness: "t3", env });
    const res = prepareBridgeArgv(["probe", "--available", `@${goodFile}`], { env, cwd: dir });
    assert.equal(res.status, "run");
    assert.deepEqual(readDiscoveryCache(cachePath)?.pairs, ["pool_alpha_1:m1", "pool_alpha_2:m2"]);
  });
});
