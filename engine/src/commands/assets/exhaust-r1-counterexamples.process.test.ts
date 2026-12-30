// Round 1 cross-family counterexample parity tests for PR #3238 / #3235 (D1, R1, R3).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { resetWrite } from "../../slice-router/wrote.ts";
import { runExhaust } from "./exhaust.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const SKILL_MD = join(REPO_ROOT, "skills/agent-orchestration/SKILL.md");
const SKILL_VERSION =
  readFileSync(SKILL_MD, "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
const NOW = "2026-12-25T10:00:00+00:00";
const HOST_ID = "0123456789abcdef0123456789abcdef";

function withTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-exhaust-r1-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeEnv(dir: string, assets: string, extra: Record<string, string | undefined> = {}) {
  const st = join(dir, ".local", "state", "agent-orchestration");
  mkdirSync(st, { recursive: true });
  writeFileSync(join(st, "host-id"), `${HOST_ID}\n`, "utf8");
  return {
    HOME: dir,
    XDG_STATE_HOME: join(dir, ".local", "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: HOST_ID,
    TZ: "UTC",
    PATH: process.env.PATH ?? "",
    ...extra,
  };
}

function runBoth(
  label: string,
  yaml: string,
  argv: readonly string[],
  extraEnv: Record<string, string | undefined> = {},
) {
  let py = { rc: -1, stdout: "", stderr: "", assets: "", ledger: "" };
  let ts = { status: "", rc: -1, stdout: "", stderr: "", assets: "", ledger: "" };
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const ledger = join(dir, "ledger.jsonl");
    writeFileSync(assets, yaml, "utf8");
    const env = makeEnv(dir, assets, extraEnv);
    const out = spawnSync(
      "python3",
      [ORCH_PY, "exhaust", ...argv, "--assets", assets, "--now", NOW],
      {
        cwd: dir,
        env,
        encoding: "utf8",
      },
    );
    py = {
      rc: out.status ?? -1,
      stdout: out.stdout,
      stderr: out.stderr,
      assets: readFileSync(assets, "utf8"),
      ledger: existsSync(ledger) ? readFileSync(ledger, "utf8") : "",
    };
  });
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const ledger = join(dir, "ledger.jsonl");
    writeFileSync(assets, yaml, "utf8");
    const env = makeEnv(dir, assets, extraEnv);
    resetWrite();
    const res = runExhaust([...argv, "--assets", assets, "--now", NOW], {
      cwd: dir,
      assetsPath: assets,
      env,
      skillVersion: SKILL_VERSION,
      durable: false,
    });
    ts = {
      status: res.status,
      rc: res.status === "handled" ? res.exitCode : -1,
      stdout: res.status === "handled" ? res.stdout : "",
      stderr: res.status === "handled" ? res.stderr : "",
      assets: readFileSync(assets, "utf8"),
      ledger: existsSync(ledger) ? readFileSync(ledger, "utf8") : "",
    };
  });
  return { label, py, ts };
}

function assertExactOrDefer(
  label: string,
  yaml: string,
  argv: readonly string[],
  extraEnv: Record<string, string | undefined> = {},
): void {
  const { py, ts } = runBoth(label, yaml, argv, extraEnv);
  if (ts.status === "defer") {
    assert.equal(ts.assets, yaml, `${label}: defer must not modify assets.yaml`);
    assert.equal(ts.ledger, "", `${label}: defer must not write ledger.jsonl`);
    return;
  }
  assert.equal(ts.status, "handled", `${label}: expected handled or defer, got ${ts.status}`);
  assert.equal(ts.rc, py.rc, `${label}: exit code mismatch\nPY: ${py.stdout}\nTS: ${ts.stdout}`);
  assert.equal(ts.stdout, py.stdout, `${label}: stdout mismatch`);
  assert.equal(ts.stderr, py.stderr, `${label}: stderr mismatch`);
  assert.equal(ts.assets, py.assets, `${label}: assets.yaml mismatch`);
}

function assertExact(
  label: string,
  yaml: string,
  argv: readonly string[],
  extraEnv: Record<string, string | undefined> = {},
): void {
  const { py, ts } = runBoth(label, yaml, argv, extraEnv);
  assert.equal(ts.status, "handled", `${label}: expected handled, got ${ts.status}`);
  assert.equal(ts.rc, py.rc, `${label}: exit code mismatch\nPY: ${py.stdout}\nTS: ${ts.stdout}`);
  assert.equal(ts.stdout, py.stdout, `${label}: stdout mismatch`);
  assert.equal(ts.stderr, py.stderr, `${label}: stderr mismatch`);
  assert.equal(ts.assets, py.assets, `${label}: assets.yaml mismatch`);
}

await test("D1: multiline strings, block scalars, and shadowed duplicate providers never corrupt assets.yaml", () => {
  const cases: readonly [string, string][] = [
    ["dq-empty-no-second", 'note: "start\nproviders: []\nend"\n'],
    ["sq-empty-no-second", "note: 'start\nproviders: []\nend'\n"],
    [
      "dq-empty-providers",
      'note: "start\nproviders: []\nend"\nproviders:\n  - id: pool-b\n    status: ok\n',
    ],
    [
      "sq-empty-providers",
      "note: 'start\nproviders: []\nend'\nproviders:\n  - id: pool-b\n    status: ok\n",
    ],
    ["pipe-empty-providers", "note: |\n  start\nproviders: []\n"],
    [
      "dq-block-decoy",
      'note: "start\nproviders:\n  - id: fake\nend"\nproviders:\n  - id: pool-b\n    status: ok\n',
    ],
    [
      "plain-multiline-empty-providers",
      "note: start\nproviders: []\nend\nproviders:\n  - id: pool-b\n    status: ok\n",
    ],
    ["shadowed-empty-then-block", "providers: []\nproviders:\n  - id: pool-b\n    status: ok\n"],
    ["shadowed-block-then-empty", "providers:\n  - id: pool-b\n    status: ok\nproviders: []\n"],
    [
      "flow-collection-empty-providers",
      "note: [start,\nproviders: []\n]\nproviders:\n  - id: pool-b\n    status: ok\n",
    ],
    ["folded-block-empty-providers", "note: >-\n  start\nproviders: []\n"],
  ];
  for (const [label, yaml] of cases) {
    assertExactOrDefer(label, yaml, [
      "pool-b",
      "resets in 2h",
      "--repo",
      "demo",
      "--run-id",
      label,
    ]);
  }
});

await test("R1: flow-style decoy in multiline string or shadowed duplicate providers never emits rewrite-block", () => {
  const cases: readonly [string, string][] = [
    [
      "dq-flow-decoy",
      'note: "start\nproviders: [{id: decoy}]\nend"\nproviders:\n  - id: pool-b\n    status: ok\n',
    ],
    [
      "sq-flow-decoy",
      "note: 'start\nproviders: [{id: decoy}]\nend'\nproviders:\n  - id: pool-b\n    status: ok\n",
    ],
    [
      "shadowed-flow-then-block",
      "providers: [{id: decoy}]\nproviders:\n  - id: pool-b\n    status: ok\n",
    ],
    [
      "shadowed-block-then-flow",
      "providers:\n  - id: pool-b\n    status: ok\nproviders: [{id: decoy}]\n",
    ],
  ];
  for (const [label, yaml] of cases) {
    assertExactOrDefer(label, yaml, [
      "pool-b",
      "resets in 2h",
      "--repo",
      "demo",
      "--run-id",
      label,
    ]);
  }
});

await test("R3: flow-style rewrite advice never hides earlier Python group, alias, or partitioned errors", () => {
  const deferOrExactCases: readonly [string, string, string[]][] = [
    [
      "flow-group-absent",
      "providers: [{id: pool-a, groups: [{name: main, models: [engine-a], status: ok}]}]\n",
      ["pool-a", "resets in 2h", "--group", "absent", "--repo", "demo", "--run-id", "r3a"],
    ],
    [
      "flow-model-absent",
      "providers: [{id: pool-a, probe: {kind: antigravity}, groups: [{name: main, window: 5h, models: [m1], status: ok}]}]\n",
      ["pool-a", "resets in 2h", "--model", "absent", "--repo", "demo", "--run-id", "r3b"],
    ],
    [
      "flow-partitioned-no-flag",
      "providers: [{id: pool-a, groups: [{name: main, window: 5h, models: [m1], status: ok}]}]\n",
      ["pool-a", "resets in 2h", "--repo", "demo", "--run-id", "r3c"],
    ],
    [
      "flow-aliases-42",
      "providers: [{id: pool-a, aliases: 42}]\n",
      ["pool-a", "resets in 2h", "--repo", "demo", "--run-id", "r3d"],
    ],
    [
      "flow-aliases-42-other-prov",
      "providers: [{id: pool-a, aliases: 42}]\n",
      ["pool-b", "resets in 2h", "--repo", "demo", "--run-id", "r3e"],
    ],
    [
      "flow-aliases-ambiguous",
      "providers: [{id: pool-a, aliases: [shared]}, {id: pool-b, aliases: [shared]}]\n",
      ["shared", "resets in 2h", "--repo", "demo", "--run-id", "r3f"],
    ],
    [
      "flow-aliases-bad-scope",
      "providers: [{id: pool-a, aliases: {'bad!': [x]}}]\n",
      ["pool-a", "resets in 2h", "--repo", "demo", "--run-id", "r3g"],
    ],
    [
      "flow-unscoped-alias",
      "providers: [{id: pool-a, aliases: {direct: [route]}}, {id: pool-b, aliases: {gateway: [route]}}]\n",
      ["route", "resets in 2h", "--repo", "demo", "--run-id", "r3h"],
    ],
    [
      "flow-group-absent-with-aliases-42",
      "providers: [{id: pool-a, aliases: 42, groups: [{name: main, models: [engine-a], status: ok}]}]\n",
      ["pool-a", "resets in 2h", "--group", "absent", "--repo", "demo", "--run-id", "r3i"],
    ],
  ];
  for (const [label, yaml, argv] of deferOrExactCases) {
    assertExactOrDefer(label, yaml, argv);
  }

  // Cases where Python actually reaches duplicate-ID or layout-rewrite diagnostics.
  assertExact(
    "flow-aliases-42-with-duplicate",
    "providers: [{id: pool-a, aliases: 42}, {id: POOL-A}]\n",
    ["pool-a", "resets in 2h", "--repo", "demo", "--run-id", "r3-dup"],
  );
  assertExact(
    "flow-ambiguous-alias-unrelated-target",
    "providers: [{id: pool-a, aliases: [shared]}, {id: pool-b, aliases: [shared]}]\n",
    ["pool-c", "resets in 2h", "--repo", "demo", "--run-id", "r3-rel"],
  );
  assertExact(
    "flow-manual-reset-unpartitioned-group",
    "providers: [{id: pool-a, manual_reset: true, groups: [{name: main, models: [m1], status: ok}]}]\n",
    ["pool-a", "resets in 2h", "--repo", "demo", "--run-id", "r3-man"],
  );
});
