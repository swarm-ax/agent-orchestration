// Route contract for tracked `select` with `--rubric`, `--surface-rule`, `--run-id`, `--ref`
// (and optional `--prefer-family` on reviewer), without `--plan`.
//
// Answered (parity with Python `orch.py`, including stdout, stderr, exit code, and receipt row):
// - Tracked implementer (`--role implementer` or omitted, no `--implementer`) with `--surface-rule`,
//   `--rubric`, `--run-id`, `--ref`, `--available`, in any flag order, without `--prefer-family`.
// - Tracked reviewer (`--role reviewer` or omitted, with `--implementer`) with `--surface-rule`,
//   optional `--prefer-family` (ignored by Python's reviewer ranker), `--rubric`, `--run-id`,
//   `--ref`, `--available`.
//
// Defers unchanged (0 writes, no lock):
// - Invalid `--rubric` (`the rubric is refused`; Python exits 1 with the rubric action line and 0 writes).
// - Duplicate `--run-id` (`the run ID is refused`; Python exits 1 with the run ID action line and 0 writes).
// - `--phase` or `--current` (`tracked or phased selection`).
// - `--repo`, `--repo-dir`, or `--plan` (`tracked or phased selection`).
// - `--prefer-family` on tracked implementer (`tracked or phased selection`).
// - `--role orchestrator` with `--surface-rule` (`tracked or phased selection`).
// - `--paths` with `--surface-rule` or `--prefer-family` (`--paths needs Python`).
//
// Must never happen:
// - Zero stdout/stderr and zero ledger writes before any defer.
// - Never touch the caller's real HOME/XDG/CODEX_HOME/CLAUDE_CONFIG_DIR.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runSelect, type RoutingEnv } from "./entry.ts";

const ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");

const RUBRIC = "size=1,uncertainty=1,deps=0,consequences=1,verification=1,coordination=0";
const OFFERS = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const ORCH_PY = join(process.cwd(), "..", "skills", "agent-orchestration", "scripts", "orch.py");

type Row = Record<string, unknown>;

type Sandbox = {
  root: string;
  home: string;
  ledger: string;
  env: RoutingEnv;
  pyEnv: NodeJS.ProcessEnv;
};

function withSandbox(fn: (box: Sandbox) => void, initialRows: readonly Row[] = []): void {
  const root = mkdtempSync(join(tmpdir(), "ao-select-tracked-surface-"));
  const home = join(root, "home");
  const configDir = join(home, ".config", "agent-orchestration");
  const work = join(root, "work");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  const init = spawnSync("git", ["init", "-q"], { cwd: work, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const assetsPath = join(configDir, "assets.yaml");
  const ledger = join(configDir, "ledger.jsonl");
  writeFileSync(assetsPath, ASSETS);
  writeFileSync(
    ledger,
    initialRows.length === 0 ? "" : initialRows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  const isolated: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    _AO_HANDED_OFF: "1",
  };
  const env: RoutingEnv = {
    cwd: work,
    repoRoot: work,
    assetsPath,
    env: isolated,
  };
  try {
    fn({ root, home, ledger, env, pyEnv: isolated });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runPython(box: Sandbox, args: readonly string[]) {
  const res = spawnSync("python3", [ORCH_PY, "select", ...args], {
    cwd: box.env.cwd,
    env: box.pyEnv,
    encoding: "utf8",
  });
  assert.equal(res.error, undefined, String(res.error));
  return {
    exitCode: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function readRows(ledger: string): Row[] {
  const text = readFileSync(ledger, "utf8").trim();
  if (text === "") return [];
  return text.split("\n").map((line) => JSON.parse(line) as Row);
}

function normalizeRow(row: Row): Row {
  const copy: Row = { ...row };
  delete copy["ts"];
  delete copy["host_id"];
  delete copy["idempotency_key"];
  delete copy["skill_version"];
  return copy;
}

const REAL_SHAPES: readonly { name: string; args: readonly string[] }[] = [
  {
    name: "implementer with rubric and surface-rule",
    args: [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "bounded-work",
      "--run-id",
      "run-impl-1",
      "--ref",
      "task-1",
      "--available",
      OFFERS,
    ],
  },
  {
    name: "reviewer with rubric and surface-rule",
    args: [
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "bounded-work",
      "--run-id",
      "run-rev-1",
      "--ref",
      "task-1",
      "--available",
      OFFERS,
    ],
  },
  {
    name: "implementer with reordered flags",
    args: [
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--run-id",
      "run-impl-2",
      "--ref",
      "task-1",
      "--rubric",
      RUBRIC,
      "--available",
      OFFERS,
      "--surface-rule",
      "stacked",
    ],
  },
  {
    name: "reviewer with prefer-family and surface-rule",
    args: [
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--prefer-family",
      "openai",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "stacked",
      "--run-id",
      "run-rev-2",
      "--ref",
      "task-1",
      "--available",
      OFFERS,
    ],
  },
];

for (const shape of REAL_SHAPES) {
  await test("tracked select matches Python: " + shape.name, () => {
    let tsResult: ReturnType<typeof runSelect> | undefined;
    let tsRows: Row[] = [];
    withSandbox((box) => {
      tsResult = runSelect(shape.args, box.env);
      tsRows = readRows(box.ledger);
    });
    assert.ok(tsResult !== undefined);
    assert.equal(tsResult.kind, "handled", JSON.stringify(tsResult));

    let pyResult: ReturnType<typeof runPython> | undefined;
    let pyRows: Row[] = [];
    withSandbox((box) => {
      pyResult = runPython(box, shape.args);
      pyRows = readRows(box.ledger);
    });
    assert.ok(pyResult !== undefined);

    assert.equal(tsResult.exitCode, pyResult.exitCode);
    assert.equal(tsResult.stdout, pyResult.stdout);
    assert.equal(tsResult.stderr, pyResult.stderr);
    assert.equal(tsRows.length, 1);
    assert.equal(pyRows.length, 1);
    const tsRow = tsRows[0] ?? {};
    const pyRow = pyRows[0] ?? {};
    assert.equal(typeof tsRow["idempotency_key"], "string");
    assert.notEqual(tsRow["idempotency_key"], "");
    assert.deepEqual(normalizeRow(tsRow), normalizeRow(pyRow));
  });
}

await test("negative control: invalid rubric defers with zero writes and Python refuses identically", () => {
  const args = [
    "--role",
    "implementer",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--rubric",
    "invalid",
    "--surface-rule",
    "bounded-work",
    "--run-id",
    "run-bad-rubric",
    "--ref",
    "task-1",
    "--available",
    OFFERS,
  ];
  withSandbox((box) => {
    const res = runSelect(args, box.env);
    assert.equal(res.kind, "defer");
    assert.equal(res.reason, "the rubric is refused");
    assert.deepEqual(readRows(box.ledger), []);
    const py = runPython(box, args);
    assert.equal(py.exitCode, 1);
    assert.equal(py.stderr, "");
    assert.ok(py.stdout.includes("--rubric size=N,uncertainty=N"));
    assert.deepEqual(readRows(box.ledger), []);
  });
});

await test("negative control: duplicate run-id defers with zero writes and Python refuses identically", () => {
  const existing: Row = {
    event: "select-receipt",
    ref: "other",
    run_id: "run-dup",
  };
  const args = [
    "--role",
    "implementer",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--rubric",
    RUBRIC,
    "--surface-rule",
    "bounded-work",
    "--run-id",
    "run-dup",
    "--ref",
    "task-1",
    "--available",
    OFFERS,
  ];
  withSandbox(
    (box) => {
      const res = runSelect(args, box.env);
      assert.equal(res.kind, "defer");
      assert.equal(res.reason, "the run ID is refused");
      assert.equal(readRows(box.ledger).length, 1);
      const py = runPython(box, args);
      assert.equal(py.exitCode, 1);
      assert.equal(py.stderr, "");
      assert.ok(py.stdout.includes("already exists in the ledger"));
      assert.equal(readRows(box.ledger).length, 1);
    },
    [existing],
  );
});

const DEFERRED_CONTROLS: readonly { name: string; extra: readonly string[]; role?: string }[] = [
  { name: "--phase", extra: ["--phase", "plan"] },
  { name: "--current", extra: ["--current", "codex:gpt-6-2-sol@low"] },
  { name: "--repo", extra: ["--repo", "orchard"] },
  { name: "--repo-dir", extra: ["--repo-dir", "."] },
  { name: "--plan", extra: ["--plan", "garden"] },
  { name: "implementer --prefer-family", extra: ["--prefer-family", "openai"] },
  { name: "orchestrator --surface-rule", extra: ["--coordination", "1"], role: "orchestrator" },
];

for (const control of DEFERRED_CONTROLS) {
  await test("negative control defers unchanged with zero writes: " + control.name, () => {
    const args = [
      "--role",
      control.role ?? "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--rubric",
      RUBRIC,
      "--surface-rule",
      "bounded-work",
      "--run-id",
      "run-defer",
      "--ref",
      "task-1",
      "--available",
      OFFERS,
      ...control.extra,
    ];
    withSandbox((box) => {
      const res = runSelect(args, box.env);
      assert.equal(res.kind, "defer");
      assert.equal(res.reason, "tracked or phased selection");
      assert.deepEqual(readRows(box.ledger), []);
    });
  });
}
