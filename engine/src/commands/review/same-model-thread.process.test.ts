// Differential tests for same-model review-round identity and own-thread refusal (Lane 5 Measure A).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { PyValueError } from "../landing/forge/errors.ts";
import { appendRow, makeRepoFixture } from "../landing/node-compositor-fixture.test.ts";
import { Defer } from "./report-text.ts";
import { attachIdentityEnv, reviewIdentity } from "./review-identity.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const CATALOG = join(ROOT, "skills/agent-orchestration/catalog.yaml");
const NOW = "2026-11-20T21:00:00Z";

function setup(t: TestContext) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  writeFileSync(
    fx.assets,
    [
      "version: 1",
      "providers:",
      "  - id: claudeAgent",
      "    status: ok",
      "  - id: codex",
      "    status: ok",
      "",
    ].join("\n"),
  );
  return fx;
}

function runPyRound(
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
): { exitCode: number; stdout: string; stderr: string } {
  const res = spawnSync("python3", [ORCH, "review-round", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
  });
  return { exitCode: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function stableRows(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const {
        ts: _ts,
        idempotency_key: _key,
        ...rest
      } = JSON.parse(line) as Record<string, unknown>;
      return rest;
    });
}

function baseArgs(
  fx: ReturnType<typeof setup>,
  runId: string,
  reviewer = "claudeAgent:claude-opus-5-5@xhigh",
  extra: readonly string[] = [],
): string[] {
  return [
    ...extra,
    "--repo-dir",
    fx.repo,
    "--ref",
    "EX-7",
    "--run-id",
    runId,
    "--result",
    "clean",
    "--evidence",
    "tests:passed",
    "--implementer",
    "claude-opus-5-5",
    "--reviewer",
    reviewer,
    "--base",
    fx.base,
    "--head",
    fx.head,
    "--assets",
    fx.assets,
    "--catalog",
    CATALOG,
    "--now",
    NOW,
  ];
}

void test("same-model review-round matches Python for fresh context and own-thread refusals", (t) => {
  const cases: readonly {
    readonly name: string;
    readonly runId: string;
    readonly reviewer?: string;
    readonly extraArgs?: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly wantRc: number;
  }[] = [
    {
      name: "fresh context without harness thread env",
      runId: "fresh-opus-1",
      env: {},
      wantRc: 0,
    },
    {
      name: "refuses T3 calling thread ID with zero writes",
      runId: "thread-t3-1",
      env: { T3CODE_THREAD_ID: "thread-t3-1" },
      wantRc: 1,
    },
    {
      name: "refuses Codex calling thread ID with zero writes",
      runId: "thread-codex-1",
      env: { CODEX_THREAD_ID: "thread-codex-1" },
      wantRc: 1,
    },
    {
      name: "accepts fresh run ID when T3 thread ID differs",
      runId: "fresh-thread-t3-1",
      env: { T3CODE_THREAD_ID: "thread-t3-1" },
      wantRc: 0,
    },
    {
      name: "accepts cross-family review on the calling thread ID",
      runId: "thread-t3-1",
      reviewer: "codex:gpt-6-2-sol@high",
      env: { T3CODE_THREAD_ID: "thread-t3-1" },
      wantRc: 0,
    },
    {
      name: "AGENT_ORCHESTRATION_HARNESS codex ignores T3CODE_THREAD_ID",
      runId: "thread-t3-1",
      env: { AGENT_ORCHESTRATION_HARNESS: "codex", T3CODE_THREAD_ID: "thread-t3-1" },
      wantRc: 0,
    },
    {
      name: "AGENT_ORCHESTRATION_HARNESS selects codex marker and strips whitespace",
      runId: "thread-codex-2",
      env: {
        AGENT_ORCHESTRATION_HARNESS: " codex ",
        T3CODE_THREAD_ID: "thread-t3-ignored",
        CODEX_THREAD_ID: "  thread-codex-2  ",
      },
      wantRc: 1,
    },
    {
      name: "percent-encoded thread ID refuses exact spelling only",
      runId: "thread%2D1",
      env: { T3CODE_THREAD_ID: "thread%2D1" },
      wantRc: 1,
    },
    {
      name: "percent-encoded thread ID allows decoded spelling",
      runId: "thread-1",
      env: { T3CODE_THREAD_ID: "thread%2D1" },
      wantRc: 0,
    },
  ];

  for (const [idx, c] of cases.entries()) {
    const fx = setup(t);
    const pyLedger = join(fx.dir, `state/py-${idx}.jsonl`);
    const tsLedger = join(fx.dir, `state/ts-${idx}.jsonl`);
    const env = { ...fx.env, AO_ALLOW_PYTHON: "0", AO_DAEMON_STATE_STORE: "off", ...c.env };
    const args = baseArgs(fx, c.runId, c.reviewer, c.extraArgs);
    const py = runPyRound([...args, "--ledger", pyLedger], fx.repo, env);
    assert.equal(py.exitCode, c.wantRc, `${c.name}: ${py.stdout}${py.stderr}`);
    const ts = runReviewRoundCommand([...args, "--ledger", tsLedger], {
      cwd: fx.repo,
      env,
      home: fx.env["HOME"],
    });
    assert.deepEqual(
      ts,
      {
        status: "handled",
        exitCode: py.exitCode,
        stdout: py.stdout.replaceAll(pyLedger, tsLedger),
        stderr: py.stderr,
      },
      c.name,
    );
    if (c.wantRc === 1) {
      assert.equal(existsSync(tsLedger), false, `${c.name}: refused round must not write ledger`);
      assert.equal(existsSync(pyLedger), false, `${c.name}: python oracle wrote ledger`);
    } else {
      assert.deepEqual(stableRows(tsLedger), stableRows(pyLedger), c.name);
      assert.ok(ts.stdout.includes("action: review complete"), `${c.name}: ${ts.stdout}`);
    }
  }
});

void test("reviewIdentity honors explicit current_harness over AGENT_ORCHESTRATION_HARNESS", (t) => {
  const fx = setup(t);
  const ports = {
    repoDir: fx.repo,
    ap: fx.assets,
    assets: () => new Map([["providers", []]]),
    fixCommand: () => "fix",
    env: {
      AGENT_ORCHESTRATION_HARNESS: "codex",
      T3CODE_THREAD_ID: "thread-t3-1",
      CODEX_THREAD_ID: "thread-codex-1",
    },
  };
  const shared = {
    head: fx.head,
    reviewer: "claudeAgent:claude-opus-5-5@xhigh",
    implementer: "claude-opus-5-5",
    catalog: CATALOG,
  };
  assert.throws(
    () =>
      reviewIdentity(
        { ...shared, run_id: "thread-t3-1", current_harness: "t3" },
        "demo",
        "EX-7",
        ports,
      ),
    (err: unknown) =>
      err instanceof PyValueError &&
      err.message === "run select --role reviewer with a fresh context and rerun review-round",
  );
  const allowed = reviewIdentity(
    { ...shared, run_id: "thread-codex-1", current_harness: "t3" },
    "demo",
    "EX-7",
    ports,
  );
  assert.equal(allowed.model, "claude-opus-5-5");
  assert.equal(allowed.relation, "same-family");

  const { env: _omitted, ...noEnvPorts } = ports;
  assert.throws(
    () => reviewIdentity({ ...shared, run_id: "fresh-1" }, "demo", "EX-7", noEnvPorts),
    Defer,
  );

  // Regression for Object.assign(a, bound) in runReviewRound when attachIdentityEnv wrote on `a`.
  const active: Record<string, unknown> = {
    ...shared,
    run_id: "thread-t3-1",
    current_harness: "t3",
  };
  attachIdentityEnv(active, ports.env);
  const spread = { ...active, run_id: "thread-t3-1" };
  assert.doesNotThrow(() => Object.assign(active, active));
  assert.doesNotThrow(() => Object.assign(active, spread));
  assert.throws(
    () => reviewIdentity(active, "demo", "EX-7", noEnvPorts),
    (err: unknown) =>
      err instanceof PyValueError &&
      err.message === "run select --role reviewer with a fresh context and rerun review-round",
  );
  const freshSpread = Object.assign(active, { ...active, run_id: "fresh-2" });
  assert.equal(reviewIdentity(freshSpread, "demo", "EX-7", noEnvPorts).model, "claude-opus-5-5");
});

void test("same-model --selection preserves caller env through spread and refuses own thread", (t) => {
  const rung = "claudeAgent:claude-opus-5-5@xhigh";
  const receipt = {
    event: "select-receipt",
    run_id: "sel-1",
    ts: "2026-11-20T20:00:00+00:00",
    repo: "demo",
    ref: "EX-7",
    role: "reviewer",
    complexity: "hard",
    risk: "high",
    provisional: true,
    service_tier: "default",
    rubric: null,
    rung,
    candidates: [rung],
    score_breakdown: { [rung]: { capability: 3 } },
  };
  const bound = {
    event: "select",
    run_id: "sel-1",
    worker_run: "w-1",
    role: "reviewer",
    repo: "demo",
    ref: "EX-7",
    rung,
    ts: "2026-11-20T20:30:00+00:00",
  };
  const cases = [
    { name: "own thread via --selection refused with 0 writes", thread: "w-1", wantRc: 1 },
    { name: "fresh thread via --selection accepted", thread: "other-thread", wantRc: 0 },
  ] as const;

  for (const [idx, c] of cases.entries()) {
    const fx = setup(t);
    const pyLedger = join(fx.dir, `state/sel-py-${idx}.jsonl`);
    const tsLedger = join(fx.dir, `state/sel-ts-${idx}.jsonl`);
    for (const ledger of [pyLedger, tsLedger]) {
      appendRow(ledger, receipt);
      appendRow(ledger, bound);
    }
    const beforeBytes = readFileSync(tsLedger);
    const env = {
      ...fx.env,
      AO_ALLOW_PYTHON: "0",
      AO_DAEMON_STATE_STORE: "off",
      T3CODE_THREAD_ID: c.thread,
    };
    const args = [
      "--repo-dir",
      fx.repo,
      "--ref",
      "EX-7",
      "--selection",
      "sel-1",
      "--result",
      "clean",
      "--evidence",
      "tests:passed",
      "--implementer",
      "claude-opus-5-5",
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--assets",
      fx.assets,
      "--catalog",
      CATALOG,
      "--now",
      NOW,
    ];
    const py = runPyRound([...args, "--ledger", pyLedger], fx.repo, env);
    assert.equal(py.exitCode, c.wantRc, `${c.name}: ${py.stdout}${py.stderr}`);
    const ts = runReviewRoundCommand([...args, "--ledger", tsLedger], {
      cwd: fx.repo,
      env,
      home: fx.env["HOME"],
    });
    assert.deepEqual(
      ts,
      {
        status: "handled",
        exitCode: py.exitCode,
        stdout: py.stdout.replaceAll(pyLedger, tsLedger),
        stderr: py.stderr,
      },
      c.name,
    );
    if (c.wantRc === 1) {
      assert.deepEqual(readFileSync(tsLedger), beforeBytes, `${c.name}: must not write ledger`);
    } else {
      assert.deepEqual(stableRows(tsLedger), stableRows(pyLedger), c.name);
      assert.ok(ts.stdout.includes("action: review complete"), `${c.name}: ${ts.stdout}`);
    }
  }
});
