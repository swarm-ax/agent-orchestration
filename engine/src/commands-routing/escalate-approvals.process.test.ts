import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const CLI = join(ROOT, "engine/src/cli.ts");
const ARGV = [
  "escalate",
  "--available",
  "",
  "--role",
  "implementer",
  "--current",
  "garbage",
  "--ref",
  "PR1",
  "--cause",
  "status",
];
const NO_OFFERS = "action: discover a model in a pool exposed by this harness and rerun\n";

type Run = { status: number | null; stdout: string; stderr: string; files: string[] };

function listFiles(dir: string, prefix = ""): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...listFiles(join(dir, entry.name), rel));
    else found.push(rel);
  }
  return found;
}

function runEscalate(assets: string, engine: "ts" | "python"): Run {
  const dir = mkdtempSync(join(tmpdir(), "ao-escalate-approvals-"));
  try {
    const home = join(dir, "home");
    const cfg = join(home, ".config/agent-orchestration");
    const state = join(home, ".local/state/agent-orchestration");
    const work = join(dir, "work");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(state, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(cfg, "assets.yaml"), `version: 1\n${assets}\n`);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: join(home, ".codex"),
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      AO_LEDGER_CACHE: "0",
      TZ: "UTC",
      AO_ENGINE: engine,
      ...(engine === "ts" ? { AO_ALLOW_PYTHON: "0" } : {}),
    };
    const result =
      engine === "python"
        ? spawnSync("python3", [ORCH, ...ARGV], { cwd: work, env, encoding: "utf8" })
        : spawnSync(process.execPath, [CLI, ...ARGV], { cwd: work, env, encoding: "utf8" });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      files: listFiles(dir),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("escalate matches Python on valid service_tier and approval lists", () => {
  for (const [name, assets] of [
    ["service_tier default", "providers:\n  - {id: codex, status: ok, service_tier: default}"],
    ["service_tier fast", "providers:\n  - {id: codex, status: ok, service_tier: fast}"],
    [
      "service_tier fast-when-approved",
      "providers:\n  - {id: codex, status: ok, service_tier: fast-when-approved}",
    ],
    [
      "approved_emergency list",
      "providers:\n  - {id: codex, status: ok}\npreferences:\n  approved_emergency: [gpt-6-2-sol@max]",
    ],
    [
      "approved_fast list",
      "providers:\n  - {id: codex, status: ok}\npreferences:\n  approved_fast: [codex]",
    ],
  ] as const) {
    const py = runEscalate(assets, "python");
    const ts = runEscalate(assets, "ts");
    assert.equal(py.status, 2, name);
    assert.equal(py.stdout, NO_OFFERS, name);
    assert.equal(ts.status, py.status, name);
    assert.equal(ts.stdout, py.stdout, name);
    assert.equal(ts.stderr, py.stderr, name);
    assert.deepEqual(ts.files, py.files, name);
  }
});

void test("escalate defers invalid service_tier and non-list approvals before side effects", () => {
  const expectedDefer =
    "error: assets shape\naction: this orch escalate call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset so Python answers\n";
  for (const [name, assets, pyExit, pyText] of [
    [
      "service_tier fixture",
      "providers:\n  - {id: codex, status: ok, service_tier: fixture}",
      1,
      "providers[codex].service_tier: 'fixture' not in default|fast|fast-when-approved",
    ],
    [
      "service_tier list",
      "providers:\n  - {id: codex, status: ok, service_tier: [fast]}",
      1,
      "providers[codex].service_tier: ['fast'] not in default|fast|fast-when-approved",
    ],
    [
      "service_tier null",
      "providers:\n  - {id: codex, status: ok, service_tier: null}",
      1,
      "providers[codex].service_tier: None not in default|fast|fast-when-approved",
    ],
    [
      "approved_emergency non-list",
      "providers:\n  - {id: codex, status: ok}\npreferences:\n  approved_emergency: nope",
      2,
      "discover a model in a pool exposed by this harness",
    ],
    [
      "approved_fast non-list",
      "providers:\n  - {id: codex, status: ok}\npreferences:\n  approved_fast: nope",
      2,
      "discover a model in a pool exposed by this harness",
    ],
  ] as const) {
    const py = runEscalate(assets, "python");
    const ts = runEscalate(assets, "ts");
    assert.equal(py.status, pyExit, name);
    assert.ok(py.stdout.includes(pyText), `${name}: expected ${pyText} in ${py.stdout}`);
    assert.equal(ts.status, 1, name);
    assert.equal(ts.stdout, "", name);
    assert.equal(ts.stderr, expectedDefer, name);
    assert.deepEqual(ts.files, py.files, name);
  }
});
