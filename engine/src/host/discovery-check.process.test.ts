import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const CLI = resolve(import.meta.dirname, "../cli.ts");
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
  return spawnSync("python3", [PY_ORCH, ...argv], { cwd, env, encoding: "utf8" });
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
    assert.match(pyRes.stdout, /removed_models|grok/i);

    const cliRes = runCli(argv, dir, env);
    assert.equal(
      cliRes.status,
      0,
      `expected exit 0, got ${cliRes.status}:\nstdout:\n${cliRes.stdout}\nstderr:\n${cliRes.stderr}`,
    );
    assert.match(cliRes.stdout, /removed_models|grok/i);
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
    assert.doesNotMatch(
      combined,
      /\borch discover\b/,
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
    assert.equal(cliFile.stderr, cliInline.stderr);
  });
});
