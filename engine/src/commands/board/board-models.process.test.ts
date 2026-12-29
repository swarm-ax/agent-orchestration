import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBoard } from "./entry.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");

const ASSETS = `providers:
  - id: claude
    policy: normal
    efforts: [low, high]
    max_concurrent: 2
    groups:
      - name: main
        status: ok
`;

const line = (row: Record<string, unknown>): string => JSON.stringify(row) + "\n";
const stamp = (daysAgo: number, minute = 0): string =>
  new Date(Date.now() - daysAgo * 86_400_000 + minute * 60_000).toISOString().slice(0, 19) +
  "+00:00";

const attempt = (ref: string, model: string, risk: string): string => {
  const rung = { repo: "orchard", ref, run_id: ref, provider: "claude", model, effort: "high" };
  const tier = { role: "implementer", complexity: "standard", risk };
  return (
    line({ ts: stamp(20), event: "select", ...rung, ...tier }) +
    line({ ts: stamp(20, 2), event: "complete", ...rung, ...tier, outcome: "ok" })
  );
};

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).toSorted()) out[name] = readFileSync(join(dir, name), "utf8");
  return out;
}

function makeSandbox(ledger: string | null) {
  const root = mkdtempSync(join(tmpdir(), "board-models-"));
  const home = join(root, "home");
  const config = join(home, ".config/agent-orchestration");
  const work = join(root, "work");
  mkdirSync(config, { recursive: true });
  mkdirSync(work, { recursive: true });
  const assetsPath = join(config, "assets.yaml");
  writeFileSync(assetsPath, ASSETS);
  if (ledger !== null) writeFileSync(join(config, "ledger.jsonl"), ledger);
  const env = { PATH: process.env.PATH ?? "", HOME: home, LANG: "C.UTF-8" };
  return { root, home, config, work, assetsPath, env };
}

function oracle(work: string, env: NodeJS.ProcessEnv, argv: string[]) {
  const result = spawnSync("python3", [ORCH, "board", ...argv], {
    cwd: work,
    env,
    encoding: "utf8",
  });
  return { exitCode: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

void test("board --models returns empty output when ledger is absent matching Python", () => {
  const fx = makeSandbox(null);
  try {
    const before = snapshot(fx.config);
    const ts = runBoard(["--models"], {
      cwd: fx.work,
      assetsPath: fx.assetsPath,
      home: fx.home,
      env: fx.env,
    });
    assert.deepEqual(snapshot(fx.config), before);
    const py = oracle(fx.work, fx.env, ["--models"]);
    assert.deepEqual(ts, { status: "handled", ...py });
    assert.equal(ts.exitCode, 0);
    assert.equal(ts.stdout, "");
    assert.equal(ts.stderr, "");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("board --models matches Python across two strata (top and bottom)", () => {
  const fx = makeSandbox(
    attempt("a", "claude-opus-5-5", "low") + attempt("b", "claude-sonnet-5-5", "low"),
  );
  try {
    const before = snapshot(fx.config);
    const ts = runBoard(["--models"], {
      cwd: fx.work,
      assetsPath: fx.assetsPath,
      home: fx.home,
      env: fx.env,
    });
    assert.deepEqual(snapshot(fx.config), before);
    const py = oracle(fx.work, fx.env, ["--models"]);
    assert.deepEqual(ts, { status: "handled", ...py });
    const lines = ts.stdout.trimEnd().split("\n");
    assert.ok(lines.some((row) => row.startsWith("models: top ")));
    assert.ok(lines.some((row) => row.startsWith("models: bottom ")));
    assert.ok(lines.includes("models: 2 strata | 0 ready"));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("board --models defers without writing on caller guards or non-UTF-8 output", () => {
  const cases: { name: string; ledger: string; env: Record<string, string> }[] = [
    {
      name: "AO_LEDGER_CACHE=0 with recent model-open event",
      ledger:
        attempt("a", "claude-opus-5-5", "low") +
        line({ ts: stamp(10), event: "model-open", model: "claude-opus-5-5" }),
      env: { AO_LEDGER_CACHE: "0" },
    },
    {
      name: "GIT_DIR=/nonexistent",
      ledger: attempt("a", "claude-opus-5-5", "low"),
      env: { GIT_DIR: "/nonexistent" },
    },
    {
      name: "AO_PYTHON_CLI=orch.py",
      ledger: attempt("a", "claude-opus-5-5", "low"),
      env: { AO_PYTHON_CLI: "orch.py" },
    },
    {
      name: "LC_ALL=C and PYTHONUTF8=0",
      ledger: attempt("a", "claude-opus-5-5", "low") + attempt("b", "claude-sonnet-5-5", "low"),
      env: { LC_ALL: "C", PYTHONUTF8: "0" },
    },
  ];
  for (const c of cases) {
    const fx = makeSandbox(c.ledger);
    try {
      const before = snapshot(fx.config);
      const ts = runBoard(["--models"], {
        cwd: fx.work,
        assetsPath: fx.assetsPath,
        home: fx.home,
        env: { ...fx.env, ...c.env },
      });
      assert.equal(ts.status, "defer", c.name);
      assert.deepEqual(snapshot(fx.config), before, c.name);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  }
});

void test("board --models defers without writing on unported events or extra flags", () => {
  const cases: { name: string; ledger: string; argv: string[] }[] = [
    {
      name: "model-open event",
      ledger:
        attempt("a", "claude-opus-5-5", "low") +
        line({ ts: stamp(10), event: "model-open", model: "claude-opus-5-5" }),
      argv: ["--models"],
    },
    {
      name: "--all flag",
      ledger: attempt("a", "claude-opus-5-5", "low"),
      argv: ["--models", "--all"],
    },
    {
      name: "--json flag",
      ledger: attempt("a", "claude-opus-5-5", "low"),
      argv: ["--models", "--json"],
    },
  ];
  for (const c of cases) {
    const fx = makeSandbox(c.ledger);
    try {
      const before = snapshot(fx.config);
      const ts = runBoard(c.argv, {
        cwd: fx.work,
        assetsPath: fx.assetsPath,
        home: fx.home,
        env: fx.env,
      });
      assert.equal(ts.status, "defer", c.name);
      assert.deepEqual(snapshot(fx.config), before, c.name);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  }
});
