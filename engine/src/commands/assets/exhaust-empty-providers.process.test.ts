// Differential tests for PR 2 of #3235: top-level `providers: []` normalization.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runExhaust, type ExhaustEnv } from "./entry-k5.ts";

const ORCH_PY = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const SKILL_MD = new URL("../../../../skills/agent-orchestration/SKILL.md", import.meta.url)
  .pathname;
const NOW = "2026-12-25T10:00:00+00:00";
const HOST_ID = "0123456789abcdef0123456789abcdef";
const SKILL_VERSION =
  readFileSync(SKILL_MD, "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
if (SKILL_VERSION === "") throw new Error("metadata.version not found in SKILL.md");

type Sandbox = { root: string; home: string; assets: string; ledger: string; cleanup: () => void };

function makeSandbox(assetsText: string): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "ao-exhaust-empty-"));
  const home = join(root, "home");
  const cfg = join(home, ".config", "agent-orchestration");
  const st = join(home, ".local", "state", "agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(st, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  writeFileSync(assets, assetsText, "utf8");
  writeFileSync(join(st, "host-id"), `${HOST_ID}\n`, "utf8");
  return {
    root,
    home,
    assets,
    ledger,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeEnv(sb: Sandbox, extra: Record<string, string | undefined> = {}): ExhaustEnv {
  return {
    cwd: sb.root,
    assetsPath: sb.assets,
    skillVersion: SKILL_VERSION,
    durable: false,
    env: {
      HOME: sb.home,
      XDG_STATE_HOME: join(sb.home, ".local", "state"),
      AGENT_ORCHESTRATION_ASSETS: sb.assets,
      AO_HOST_ID: HOST_ID,
      TZ: "UTC",
      PATH: process.env.PATH,
      ...extra,
    },
  };
}

const ARGV = ["claude", "resets in 2h", "--run-id", "r1", "--repo", "demo"] as const;

function runNative(sb: Sandbox) {
  resetWrite();
  const result = runExhaust(
    [...ARGV, "--assets", sb.assets, "--now", NOW],
    makeEnv(sb, { AO_ALLOW_PYTHON: "0" }),
  );
  const guard = writeGuard(["exhaust"]);
  return { result, guard, assets: readFileSync(sb.assets, "utf8") };
}

function runPython(sb: Sandbox) {
  const res = spawnSync(
    "python3",
    [ORCH_PY, "exhaust", ...ARGV, "--assets", sb.assets, "--now", NOW],
    {
      cwd: sb.root,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: {
        HOME: sb.home,
        AO_ENGINE: "python",
        XDG_STATE_HOME: join(sb.home, ".local", "state"),
        AGENT_ORCHESTRATION_ASSETS: sb.assets,
        AO_HOST_ID: HOST_ID,
        TZ: "UTC",
        PATH: process.env.PATH ?? "",
      },
    },
  );
  return {
    rc: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    assets: readFileSync(sb.assets, "utf8"),
  };
}

for (const [name, yaml] of [
  ["providers: []", "version: 1\nproviders: []\n"],
  ["providers: [] # ok", "version: 1\nproviders: [] # ok\n"],
  ["providers: [  ] # ok", "version: 1\nproviders: [  ] # ok\n"],
] as const) {
  await test(`empty list normalized matching Python: ${name}`, () => {
    const pySb = makeSandbox(yaml);
    const tsSb = makeSandbox(yaml);
    try {
      const py = runPython(pySb);
      const ts = runNative(tsSb);
      assert.equal(py.rc, 0, py.stderr);
      assert.equal(ts.result.status, "handled", JSON.stringify(ts.result));
      assert.equal(ts.result.exitCode, py.rc);
      assert.equal(ts.result.stdout, py.stdout);
      assert.equal(ts.assets, py.assets);
      assert.notEqual(ts.guard, undefined);
    } finally {
      pySb.cleanup();
      tsSb.cleanup();
    }
  });
}

for (const [name, yaml] of [
  [
    "double-quoted multiline with real providers block",
    'version: 1\nnote: "start\nproviders: []\nend"\nproviders:\n  - id: claude\n    status: ok\n',
  ],
  [
    "double-quoted multiline without real providers block",
    'version: 1\nnote: "start\nproviders: []\nend"\n',
  ],
  [
    "single-quoted multiline with real providers block",
    "version: 1\nnote: 'start\nproviders: []\nend'\nproviders:\n  - id: claude\n    status: ok\n",
  ],
  [
    "literal block scalar with real providers block",
    "version: 1\nnote: |\n  start\n  providers: []\n  end\nproviders:\n  - id: claude\n    status: ok\n",
  ],
  [
    "folded block scalar with real providers block",
    "version: 1\nnote: >\n  start\n  providers: []\n  end\nproviders:\n  - id: claude\n    status: ok\n",
  ],
] as const) {
  await test(`D1 never corrupts note: ${name}`, () => {
    const sb = makeSandbox(yaml);
    try {
      const ts = runNative(sb);
      assert.equal(ts.result.status, "defer", JSON.stringify(ts.result));
      assert.equal(ts.guard, undefined);
      assert.equal(ts.assets, yaml);
    } finally {
      sb.cleanup();
    }
  });
}

for (const [name, yaml] of [
  [
    "opening bracket in note",
    "version: 1\nnote: tracking [draft\nproviders:\n  - id: claude\n    status: ok\n",
  ],
  [
    "closing bracket in note",
    "version: 1\nnote: tracking draft]\nproviders:\n  - id: claude\n    status: ok\n",
  ],
] as const) {
  await test(`R4 updates block providers natively under AO_ALLOW_PYTHON=0: ${name}`, () => {
    const pySb = makeSandbox(yaml);
    const tsSb = makeSandbox(yaml);
    try {
      const py = runPython(pySb);
      const ts = runNative(tsSb);
      assert.equal(py.rc, 0, py.stderr);
      assert.equal(ts.result.status, "handled", JSON.stringify(ts.result));
      assert.equal(ts.result.exitCode, py.rc);
      assert.equal(ts.result.stdout, py.stdout);
      assert.equal(ts.assets, py.assets);
      assert.notEqual(ts.guard, undefined);
    } finally {
      pySb.cleanup();
      tsSb.cleanup();
    }
  });
}
