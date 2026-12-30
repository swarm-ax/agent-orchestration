// Differential tests for `--now` clock propagation in `orch.py defer` (F1):
// exhaustion windows and existing `defer-work` holds must be evaluated at `--now`, not `Date.now()`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runDefer } from "./entry.ts";
import type { RoutingEnv } from "./types.ts";

const root = join(import.meta.dirname, "../../..");
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const WORKER = ["--complexity", "standard", "--risk", "low"];
const CLAUDE_ONLY = "claude:claude-opus-5-5";

function sandbox(assets: string) {
  const base = mkdtempSync(join(tmpdir(), "defer-clock-"));
  const [home, xdg, work] = [join(base, "home"), join(base, "state"), join(base, "work")];
  const assetsDir = join(home, ".config/agent-orchestration");
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(work, { recursive: true });
  const [assetsPath, ledgerPath] = [
    join(assetsDir, "assets.yaml"),
    join(assetsDir, "ledger.jsonl"),
  ];
  writeFileSync(assetsPath, assets);
  return { base, home, xdg, work, assetsPath, ledgerPath };
}
type Box = ReturnType<typeof sandbox>;

function runPy(box: Box, args: readonly string[]) {
  return spawnSync("python3", [orch, "defer", ...args], {
    cwd: box.work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      XDG_STATE_HOME: box.xdg,
      AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
      AO_HOST_ID: "test-host",
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });
}

function runTs(box: Box, args: readonly string[]) {
  const env: RoutingEnv = {
    cwd: box.work,
    assetsPath: box.assetsPath,
    repoRoot: box.work,
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      XDG_STATE_HOME: box.xdg,
      AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
      AO_HOST_ID: "test-host",
      LANG: "C.UTF-8",
    },
  };
  resetWrite();
  try {
    const res = runDefer(args, env);
    if (res.kind === "defer") assert.equal(writeGuard(["defer", ...args]), undefined);
    return res;
  } finally {
    resetWrite();
  }
}

const readGates = (ledger: string): Record<string, unknown> | null =>
  existsSync(`${ledger}.gates.json`)
    ? (JSON.parse(readFileSync(`${ledger}.gates.json`, "utf8")) as Record<string, unknown>)
    : null;

const EXHAUSTED_ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: exhausted",
  "    exhausted_until: 2026-12-20T00:00:00+00:00",
  "",
].join("\n");

const EXISTING_HOLD = JSON.stringify({
  "defer-work:work/PR-9": {
    gate: "defer-work",
    ref: "work/PR-9",
    reason: "hold",
    inputs: null,
    grants: {},
    retry_after: "2026-12-20T00:02:00+00:00",
    followups: [],
  },
});

await test("capped orchestrator with an exhausted offer defers before writing", () => {
  const [pyBox, tsBox] = [sandbox(EXHAUSTED_ASSETS), sandbox(EXHAUSTED_ASSETS)];
  try {
    const args = [
      "--ref",
      "PR-9",
      "--role",
      "orchestrator",
      "--coordination",
      "1",
      "--available",
      CLAUDE_ONLY,
      "--pool-busy",
      "claude=2",
      "--now",
      "2026-12-10T00:00:00+00:00",
    ];
    const expected = runPy(pyBox, args);
    assert.equal(expected.status, 0, expected.stdout + expected.stderr);
    const actual = runTs(tsBox, args);
    assert.equal(actual.kind, "defer", JSON.stringify(actual));
    assert.equal(readGates(tsBox.ledgerPath), null);
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

await test("F1: --now before exhausted_until must not dispatch or delete defer-work hold", () => {
  const [pyBox, tsBox] = [sandbox(EXHAUSTED_ASSETS), sandbox(EXHAUSTED_ASSETS)];
  try {
    writeFileSync(`${pyBox.ledgerPath}.gates.json`, `${EXISTING_HOLD}\n`);
    writeFileSync(`${tsBox.ledgerPath}.gates.json`, `${EXISTING_HOLD}\n`);
    const args = [
      "--ref",
      "PR-9",
      ...WORKER,
      "--available",
      CLAUDE_ONLY,
      "--now",
      "2026-12-10T00:00:00+00:00",
    ];
    const expected = runPy(pyBox, args);
    assert.equal(expected.status, 0, expected.stdout + expected.stderr);
    const actual = runTs(tsBox, args);
    if (actual.kind === "handled") {
      assert.equal(actual.exitCode, expected.status);
      assert.equal(actual.stdout, expected.stdout);
      assert.deepEqual(readGates(tsBox.ledgerPath), readGates(pyBox.ledgerPath));
    } else {
      assert.equal(actual.kind, "defer");
      assert.deepEqual(readGates(tsBox.ledgerPath), JSON.parse(EXISTING_HOLD));
    }
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

await test("F1: --now after exhausted_until expires exhaustion, exits 5, and resolves defer-work hold", () => {
  const [pyBox, tsBox] = [sandbox(EXHAUSTED_ASSETS), sandbox(EXHAUSTED_ASSETS)];
  try {
    writeFileSync(`${pyBox.ledgerPath}.gates.json`, `${EXISTING_HOLD}\n`);
    writeFileSync(`${tsBox.ledgerPath}.gates.json`, `${EXISTING_HOLD}\n`);
    const args = [
      "--ref",
      "PR-9",
      ...WORKER,
      "--available",
      CLAUDE_ONLY,
      "--now",
      "2026-12-21T00:00:00+00:00",
    ];
    const expected = runPy(pyBox, args);
    assert.equal(expected.status, 5, expected.stdout + expected.stderr);
    const actual = runTs(tsBox, args);
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.deepEqual(readGates(tsBox.ledgerPath), readGates(pyBox.ledgerPath));
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

await test("F1: --now with timezone offset evaluates exhausted_until at exact UTC instant", () => {
  const [pyBox, tsBox] = [sandbox(EXHAUSTED_ASSETS), sandbox(EXHAUSTED_ASSETS)];
  try {
    const args = [
      "--ref",
      "PR-10",
      ...WORKER,
      "--available",
      CLAUDE_ONLY,
      "--now",
      "2026-12-20T04:00:00+05:00",
    ];
    const expected = runPy(pyBox, args);
    assert.equal(expected.status, 0, expected.stdout + expected.stderr);
    const actual = runTs(tsBox, args);
    if (actual.kind === "handled") {
      assert.equal(actual.exitCode, expected.status);
      assert.equal(actual.stdout, expected.stdout);
      assert.deepEqual(readGates(tsBox.ledgerPath), readGates(pyBox.ledgerPath));
    } else {
      assert.equal(actual.kind, "defer");
      assert.equal(existsSync(`${tsBox.ledgerPath}.gates.json`), false);
    }
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});
