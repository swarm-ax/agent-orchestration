import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";

import { releasedCommands } from "../../tooling/oracle-pin-guard.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const CLI = resolve(import.meta.dirname, "../cli.ts");
const SHIM = join(ROOT, "skills/agent-orchestration/scripts/orch");
const PY_ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const REAL_PY = execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim();
const BASE_ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");
const SELECT_ARGS = [
  "select",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
];
const HOLDING_COMMANDS = new Set(["discover", "select", "launch", "escalate", "land-check"]);

function listTree(rootDir: string, prefix = ""): string[] {
  if (!existsSync(rootDir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listTree(join(rootDir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function makeSandbox(assetsBody: string) {
  const dir = mkdtempSync(join(tmpdir(), "ao-select-released-"));
  const home = join(dir, "home");
  const state = join(dir, "state");
  const bin = join(dir, "bin");
  const pyMarker = join(dir, "python-ran");
  const assets = join(home, ".config/agent-orchestration/assets.yaml");
  mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(assets, assetsBody, "utf8");
  const wrapper = join(dir, "engine-wrapper");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const pySpy = join(bin, "python3");
  writeFileSync(
    pySpy,
    `#!/bin/sh\nprintf '1\\n' >> "${pyMarker}"\nexec "${REAL_PY}" "$@"\n`,
    "utf8",
  );
  chmodSync(pySpy, 0o755);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_STATE_HOME: state,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_BIN_PATH: wrapper,
    AO_OFFLINE: "1",
    AO_HOST_ID: "test-host-id",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  };
  return {
    dir,
    home,
    state,
    pyMarker,
    env,
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

void test("shim e2e: released select reaches engine, slice_overrides rolls back to Python, defer writes and prints nothing extra", () => {
  const released = makeSandbox(BASE_ASSETS);
  const pyOracle = makeSandbox(BASE_ASSETS);
  try {
    const engRes = spawnSync("/bin/sh", [SHIM, ...SELECT_ARGS], {
      cwd: released.dir,
      env: released.env,
      encoding: "utf8",
    });
    const pyRes = spawnSync(REAL_PY, ["-I", PY_ORCH, ...SELECT_ARGS], {
      cwd: pyOracle.dir,
      env: { ...pyOracle.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
    });
    assert.equal(engRes.status, 0, engRes.stderr);
    assert.equal(existsSync(released.pyMarker), false, "released select must not invoke Python");
    assert.deepEqual(
      [engRes.status, engRes.stdout, engRes.stderr],
      [pyRes.status, pyRes.stdout, pyRes.stderr],
    );
    assert.deepEqual(listTree(released.state), listTree(pyOracle.state));
  } finally {
    released.done();
    pyOracle.done();
  }

  const overrideBody = `preferences:\n  runtime:\n    slice_overrides:\n      select: python\n${BASE_ASSETS}`;
  const overridden = makeSandbox(overrideBody);
  const pyOvOracle = makeSandbox(overrideBody);
  try {
    const shimRes = spawnSync("/bin/sh", [SHIM, ...SELECT_ARGS], {
      cwd: overridden.dir,
      env: overridden.env,
      encoding: "utf8",
    });
    const pyRes = spawnSync(REAL_PY, ["-I", PY_ORCH, ...SELECT_ARGS], {
      cwd: pyOvOracle.dir,
      env: { ...pyOvOracle.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
    });
    assert.equal(shimRes.status, 0, shimRes.stderr);
    assert.equal(
      existsSync(overridden.pyMarker),
      true,
      "slice_overrides: {select: python} must route to Python",
    );
    assert.deepEqual(
      [shimRes.status, shimRes.stdout, shimRes.stderr],
      [pyRes.status, pyRes.stdout, pyRes.stderr],
    );
    assert.deepEqual(listTree(overridden.state), listTree(pyOvOracle.state));
  } finally {
    overridden.done();
    pyOvOracle.done();
  }

  // --now causes the engine's select handler to defer cleanly to Python with no extra output or writes
  const deferArgs = [...SELECT_ARGS, "--now", "2026-03-02T12:00:00+00:00"];
  const deferred = makeSandbox(BASE_ASSETS);
  const pyDefOracle = makeSandbox(BASE_ASSETS);
  try {
    const shimRes = spawnSync("/bin/sh", [SHIM, ...deferArgs], {
      cwd: deferred.dir,
      env: deferred.env,
      encoding: "utf8",
    });
    const pyRes = spawnSync(REAL_PY, ["-I", PY_ORCH, ...deferArgs], {
      cwd: pyDefOracle.dir,
      env: { ...pyDefOracle.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
    });
    assert.equal(shimRes.status, 0, shimRes.stderr);
    assert.equal(existsSync(deferred.pyMarker), true, "deferred select must fall back to Python");
    assert.deepEqual(
      [shimRes.status, shimRes.stdout, shimRes.stderr],
      [pyRes.status, pyRes.stdout, pyRes.stderr],
    );
    assert.deepEqual(listTree(deferred.state), listTree(pyDefOracle.state));
    assert.deepEqual(listTree(deferred.home), listTree(pyDefOracle.home));
  } finally {
    deferred.done();
    pyDefOracle.done();
  }
});

void test("no released command other than the five holding commands holds on missing discovery", () => {
  const nonHolding = releasedCommands(ROOT).filter((cmd) => !HOLDING_COMMANDS.has(cmd));
  assert.deepEqual(nonHolding, ["check", "item", "log", "dispatch-check"]);
  const box = makeSandbox(BASE_ASSETS);
  try {
    const t3Env: NodeJS.ProcessEnv = { ...box.env, T3CODE_THREAD_ID: "t-non-holding" };
    for (const args of [
      ["check"],
      ["item", "missing.md", "a"],
      ["log", "--event", "friction", "--ref", "i-1", "--note", "n"],
      ["dispatch-check", "--help"],
    ]) {
      const res = spawnSync("/bin/sh", [SHIM, ...args], {
        cwd: box.dir,
        env: t3Env,
        encoding: "utf8",
      });
      assert.ok(!res.stdout.includes("discover"), `${args[0]} stdout: ${res.stdout}`);
      assert.ok(!res.stderr.includes("discover"), `${args[0]} stderr: ${res.stderr}`);
      assert.equal(
        existsSync(join(box.state, "agent-orchestration/discovery")),
        false,
        `${args[0]} must not create discovery cache`,
      );
    }
  } finally {
    box.done();
  }
});
