// Differential parity of plain `defer` gate verdict against real `orch.py`.
// Every test runs in a fresh temporary HOME/XDG_STATE_HOME; deferred calls write nothing.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runDefer } from "./entry.ts";
import type { RoutingEnv, RoutingResult } from "./types.ts";

const root = join(import.meta.dirname, "../../..");
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";
const KNOWN = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const PAIR_CLAUDE = "claude:claude-opus-5-5";
const PAIR_CODEX = "codex:gpt-6-2-sol";
const PAIR_SONNET = "claude:claude-sonnet-5-5";
const WORKER = ["--complexity", "standard", "--risk", "low"];
const HEX_32 = pythonRegex(String.raw`^[0-9a-f]{32}\Z`);
const ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";

type Row = Record<string, unknown>;
type Case = {
  name: string;
  args: readonly string[];
  assets?: string | null;
  files?: Record<string, string>;
  home?: Record<string, string>;
  env?: Record<string, string>;
  rows?: readonly Row[];
  defers?: boolean;
  exit?: number;
  withNow?: boolean;
  withAssetsFlag?: boolean;
  withLedgerFlag?: boolean;
  steps?: readonly { args: readonly string[]; exit?: number; pythonOnly?: boolean }[];
};

const listing = (dir: string) =>
  existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : [];
function writeFiles(base: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), body);
  }
}
function normalizeRow(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "idempotency_key") {
      assert.ok(HEX_32.test(String(v)));
      continue;
    }
    if (k === "host_id") {
      assert.equal(typeof v, "string");
      assert.notEqual(v, "");
      continue;
    }
    out[k] = v;
  }
  return out;
}
const readLedger = (p: string): Row[] =>
  !existsSync(p) || readFileSync(p, "utf8") === ""
    ? []
    : readFileSync(p, "utf8")
        .trimEnd()
        .split("\n")
        .map((l) => normalizeRow(JSON.parse(l) as Row));
const readGates = (ledger: string): Record<string, unknown> | null =>
  existsSync(`${ledger}.gates.json`)
    ? (JSON.parse(readFileSync(`${ledger}.gates.json`, "utf8")) as Record<string, unknown>)
    : null;

function makeSandbox(spec: Pick<Case, "assets" | "files" | "home" | "rows">) {
  const base = mkdtempSync(join(tmpdir(), "defer-gate-"));
  const [home, xdg, work] = [join(base, "home"), join(base, "state"), join(base, "work")];
  const assetsDir = join(home, ".config/agent-orchestration");
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(work, { recursive: true });
  const [assetsPath, ledgerPath] = [
    join(assetsDir, "assets.yaml"),
    join(assetsDir, "ledger.jsonl"),
  ];
  if (spec.assets !== null) writeFileSync(assetsPath, spec.assets ?? ASSETS);
  if (spec.rows !== undefined)
    writeFileSync(
      ledgerPath,
      spec.rows.length === 0 ? "" : `${spec.rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
    );
  writeFiles(assetsDir, spec.home ?? {});
  writeFiles(work, spec.files ?? {});
  return { base, home, xdg, work, assetsDir, assetsPath, ledgerPath };
}
type Box = ReturnType<typeof makeSandbox>;
const runPy = (box: Box, args: readonly string[], extra: Record<string, string> = {}) =>
  spawnSync("python3", [orch, "defer", ...args], {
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
      ...extra,
    },
  });
function runTs(
  box: Box,
  args: readonly string[],
  extra: Record<string, string> = {},
): RoutingResult {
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
      ...extra,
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

const cases: Case[] = [
  {
    name: "implementer default role dispatches and records defer hold",
    args: ["--ref", "PR-10", ...WORKER, "--available", KNOWN],
    exit: 5,
  },
  {
    name: "implementer explicit role dispatches and records defer hold",
    args: ["--ref", "PR-11", "--role", "implementer", ...WORKER, "--available", KNOWN],
    exit: 5,
  },
  {
    name: "implementer with explicit --repo, --assets, --ledger and --now",
    args: [
      "--ref",
      "PR-12",
      "--role",
      "implementer",
      ...WORKER,
      "--repo",
      "demo-app",
      "--available",
      KNOWN,
    ],
    withAssetsFlag: true,
    withLedgerFlag: true,
    exit: 5,
  },
  {
    name: "implementer without assets.yaml dispatches and writes gate index",
    args: ["--ref", "PR-13", "--role", "implementer", ...WORKER, "--available", KNOWN],
    assets: null,
    exit: 5,
  },
  {
    name: "implementer with @file discovery input",
    args: ["--ref", "PR-14", "--role", "implementer", ...WORKER, "--available", "@pairs.txt"],
    files: { "pairs.txt": `${KNOWN}\n` },
    exit: 5,
  },
  {
    name: "reviewer explicit stage 1 (different family)",
    args: [
      "--ref",
      "PR-20",
      "--role",
      "reviewer",
      ...WORKER,
      "--implementer",
      "claude-opus-5-5",
      "--available",
      KNOWN,
    ],
    exit: 5,
  },
  {
    name: "reviewer implicit role stage 2 (same family different model)",
    args: [
      "--ref",
      "PR-21",
      ...WORKER,
      "--implementer",
      "claude-opus-5-5",
      "--available",
      `${PAIR_CLAUDE},${PAIR_SONNET}`,
    ],
    exit: 5,
  },
  {
    name: "reviewer stage 3 (same model fresh context)",
    args: [
      "--ref",
      "PR-22",
      "--role",
      "reviewer",
      ...WORKER,
      "--implementer",
      "claude-opus-5-5",
      "--available",
      PAIR_CLAUDE,
    ],
    exit: 5,
  },
  {
    name: "orchestrator single provider ladder (no switch)",
    args: [
      "--ref",
      "PR-30",
      "--role",
      "orchestrator",
      "--coordination",
      "1",
      "--available",
      PAIR_CLAUDE,
    ],
    exit: 5,
  },
  {
    name: "orchestrator two providers with phase-boundary switch",
    args: ["--ref", "PR-31", "--role", "orchestrator", "--coordination", "2", "--available", KNOWN],
    exit: 5,
  },
  {
    name: "bad --available entry with assets.yaml exits 1 with no writes",
    args: ["--ref", "PR-48", ...WORKER, "--available", "badentry"],
    exit: 1,
  },
  {
    name: "repeated exit 5 with same inputs writes no duplicate ledger row",
    args: [],
    steps: [
      { args: ["--ref", "PR-50", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
      { args: ["--ref", "PR-50", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
    ],
  },
  {
    name: "exit 5 -> Python pool-cap exit 0 -> native exit 5 resolves and re-holds",
    args: [],
    steps: [
      { args: ["--ref", "PR-51", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
      {
        args: ["--ref", "PR-51", ...WORKER, "--available", PAIR_CLAUDE, "--pool-busy", "claude=2"],
        exit: 0,
        pythonOnly: true,
      },
      { args: ["--ref", "PR-51", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
    ],
  },
  {
    name: "exit 5 with changed --available updates digest and appends row",
    args: [],
    steps: [
      { args: ["--ref", "PR-52", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
      { args: ["--ref", "PR-52", ...WORKER, "--available", KNOWN], exit: 5 },
    ],
  },
  {
    name: "invalid existing .gates.json entries ignored with note",
    args: ["--ref", "PR-53", ...WORKER, "--available", PAIR_CLAUDE],
    home: { "ledger.jsonl.gates.json": '{"bad":{"not":"valid"}}\n' },
    exit: 5,
  },
  {
    name: "implementer with prior complete row in ledger matches Python",
    args: ["--ref", "PR-76", ...WORKER, "--available", KNOWN],
    rows: [
      {
        event: "complete",
        ts: "2026-12-24T10:00:00+00:00",
        repo: "work",
        ref: "PR-1",
        role: "implementer",
        provider: "claude",
        model: "claude-opus-5-5",
        effort: "medium",
        complexity: "standard",
        risk: "low",
        outcome: "ok",
      },
    ],
    exit: 5,
  },
  {
    name: "implementer with runtime engine ts in assets.yaml matches Python",
    args: ["--ref", "PR-77", ...WORKER, "--available", KNOWN],
    assets: `${ASSETS}preferences:\n  runtime:\n    engine: ts\n`,
    exit: 5,
  },
  // Must-defer forms (Slice B, Slice C, pool caps, unmodelled)
  {
    name: "user-hold defers (slice B)",
    args: ["--ref", "PR-60", "--user-hold", "--needs", "provider:codex/T3"],
    defers: true,
  },
  {
    name: "user-hold with --after defers (slice B)",
    args: [
      "--ref",
      "PR-61",
      "--user-hold",
      "--needs",
      "T2",
      "--after",
      "2026-12-26T00:00:00+00:00",
    ],
    defers: true,
  },
  {
    name: "--plan defers",
    args: ["--ref", "PR-62", "--plan", "p.md", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--pool-busy defers",
    args: ["--ref", "PR-62b", ...WORKER, "--available", PAIR_CLAUDE, "--pool-busy", "claude=2"],
    defers: true,
  },
  {
    name: "--ui defers",
    args: ["--ref", "PR-63", "--ui", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--prefer-family defers",
    args: ["--ref", "PR-64", "--prefer-family", "claude", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--below-tier defers",
    args: ["--ref", "PR-65", "--below-tier", "wait", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--catalog defers",
    args: ["--ref", "PR-66", "--catalog", "cat.yaml", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--full defers",
    args: ["--ref", "PR-67", "--full", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "assets max_concurrent instance cap defers",
    args: ["--ref", "PR-68", ...WORKER, "--available", KNOWN],
    assets:
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n    max_concurrent: 2\n  - id: codex\n    status: ok\n",
    defers: true,
  },
  {
    name: "assets implementer_family preference defers",
    args: ["--ref", "PR-69", ...WORKER, "--available", KNOWN],
    assets: `${ASSETS}preferences:\n  implementer_family: claude\n`,
    defers: true,
  },
  {
    name: "assets with followups defers",
    args: ["--ref", "PR-70", ...WORKER, "--available", KNOWN],
    assets: `${ASSETS}followups:\n  - kind: resume\n    ref: old-item\n    needs: provider:codex/T3\n    recorded_at: 2026-12-20T00:00:00+00:00\n`,
    defers: true,
  },
  {
    name: "assets with float field defers",
    args: ["--ref", "PR-71", ...WORKER, "--available", KNOWN],
    assets: "version: 1\nproviders:\n  - id: claude\n    status: ok\n    used_percent: 42.5\n",
    defers: true,
  },
  {
    name: "no candidate meets tier defers",
    args: [
      "--ref",
      "PR-72",
      "--complexity",
      "frontier",
      "--risk",
      "high",
      "--available",
      "claude:claude-haiku-5-5",
    ],
    defers: true,
  },
  {
    name: "existing .gates.json with week-date retry_after defers",
    args: ["--ref", "PR-73", ...WORKER, "--available", PAIR_CLAUDE],
    home: {
      "ledger.jsonl.gates.json": JSON.stringify({
        "defer:work/PR-73": {
          gate: "defer",
          ref: "work/PR-73",
          reason: "usable-selection",
          inputs: null,
          grants: {},
          retry_after: "2026-W01-1T00:00:00+00:00",
          followups: [],
        },
      }),
    },
    defers: true,
  },
  {
    name: "TZ mismatch without --now defers",
    args: ["--ref", "PR-75", ...WORKER, "--available", KNOWN],
    env: { TZ: "Pacific/Auckland" },
    withNow: false,
    defers: true,
  },
  {
    name: "harness thread env with open plan defers for coordinator routing",
    args: ["--ref", "PR-74", "--role", "orchestrator", "--coordination", "1", "--available", KNOWN],
    home: { "plans/p.md": "# Plan\n" },
    env: { T3CODE_THREAD_ID: "thread-1" },
    defers: true,
  },
];

for (const spec of cases) {
  await test(spec.name, () => {
    const [pyBox, tsBox] = [makeSandbox(spec), makeSandbox(spec)];
    try {
      const steps: readonly {
        args: readonly string[];
        exit?: number | undefined;
        pythonOnly?: boolean;
      }[] = spec.steps ?? [{ args: spec.args, exit: spec.exit }];
      if (spec.defers === true) {
        const before = [listing(tsBox.home), listing(tsBox.work)];
        const first = steps[0];
        assert.ok(first !== undefined);
        const actual = runTs(
          tsBox,
          [...first.args, ...(spec.withNow === false ? [] : ["--now", NOW])],
          spec.env,
        );
        assert.equal(actual.kind, "defer", JSON.stringify(actual));
        assert.deepEqual(
          [listing(tsBox.home), listing(tsBox.work)],
          before,
          "deferred call must not write",
        );
        return;
      }
      for (const step of steps) {
        const extra = spec.withNow === false ? [] : ["--now", NOW];
        const pyExtra = [
          ...extra,
          ...(spec.withAssetsFlag === true ? ["--assets", pyBox.assetsPath] : []),
          ...(spec.withLedgerFlag === true ? ["--ledger", pyBox.ledgerPath] : []),
        ];
        const tsExtra = [
          ...extra,
          ...(spec.withAssetsFlag === true ? ["--assets", tsBox.assetsPath] : []),
          ...(spec.withLedgerFlag === true ? ["--ledger", tsBox.ledgerPath] : []),
        ];
        if (step.pythonOnly === true) {
          assert.equal(runPy(tsBox, [...step.args, ...tsExtra], spec.env).status, step.exit);
          assert.equal(runPy(pyBox, [...step.args, ...pyExtra], spec.env).status, step.exit);
          continue;
        }
        const actual = runTs(tsBox, [...step.args, ...tsExtra], spec.env);
        const expected = runPy(pyBox, [...step.args, ...pyExtra], spec.env);
        assert.equal(actual.kind, "handled", JSON.stringify(actual));
        if (step.exit !== undefined) assert.equal(actual.exitCode, step.exit);
        assert.equal(actual.exitCode, expected.status);
        assert.equal(actual.stdout, expected.stdout);
        assert.equal(actual.stderr, expected.stderr);
        assert.deepEqual(readGates(tsBox.ledgerPath), readGates(pyBox.ledgerPath));
        assert.deepEqual(readLedger(tsBox.ledgerPath), readLedger(pyBox.ledgerPath));
      }
    } finally {
      rmSync(pyBox.base, { recursive: true, force: true });
      rmSync(tsBox.base, { recursive: true, force: true });
    }
  });
}

await test("concurrent native and Python defer writers preserve every .gates.json entry", async () => {
  const box = makeSandbox({ assets: ASSETS });
  try {
    const pyChild = spawn(
      "python3",
      [orch, "defer", "--ref", "PR-101", ...WORKER, "--available", PAIR_CLAUDE, "--now", NOW],
      {
        cwd: box.work,
        env: {
          PATH: process.env.PATH,
          HOME: box.home,
          XDG_STATE_HOME: box.xdg,
          AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
          AO_HOST_ID: "test-host",
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const tsResult = runTs(box, [
      "--ref",
      "PR-102",
      ...WORKER,
      "--available",
      PAIR_CODEX,
      "--now",
      NOW,
    ]);
    assert.equal(tsResult.kind, "handled", JSON.stringify(tsResult));
    assert.equal(tsResult.exitCode, 5);
    assert.equal(await new Promise<number | null>((r) => pyChild.once("close", r)), 5);
    const gates = readGates(box.ledgerPath);
    assert.ok(gates !== null);
    assert.ok(Object.hasOwn(gates, "defer:work/PR-102"));
    assert.ok(Object.hasOwn(gates, "defer:work/PR-101"));
    assert.equal(readLedger(box.ledgerPath).length, 2);
  } finally {
    rmSync(box.base, { recursive: true, force: true });
  }
});

await test("git checkout with origin remote derives repo name matching Python", () => {
  const [pyBox, tsBox] = [makeSandbox({ assets: ASSETS }), makeSandbox({ assets: ASSETS })];
  try {
    for (const box of [pyBox, tsBox]) {
      spawnSync("git", ["init", "-q"], { cwd: box.work });
      spawnSync("git", ["remote", "add", "origin", "https://example.com/org/sample-repo.git"], {
        cwd: box.work,
      });
    }
    const args = ["--ref", "PR-200", ...WORKER, "--available", PAIR_CLAUDE, "--now", NOW];
    const [actual, expected] = [runTs(tsBox, args), runPy(pyBox, args)];
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.deepEqual(readGates(tsBox.ledgerPath), readGates(pyBox.ledgerPath));
    assert.deepEqual(readLedger(tsBox.ledgerPath), readLedger(pyBox.ledgerPath));
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

await test("missing ledger parent directory is created on handled verdict", () => {
  const [pyBox, tsBox] = [makeSandbox({ assets: ASSETS }), makeSandbox({ assets: ASSETS })];
  try {
    const [pyLedger, tsLedger] = [
      join(pyBox.base, "nested/dir/ledger.jsonl"),
      join(tsBox.base, "nested/dir/ledger.jsonl"),
    ];
    const args = ["--ref", "PR-NESTED", ...WORKER, "--available", PAIR_CLAUDE, "--now", NOW];
    const [actual, expected] = [
      runTs(tsBox, [...args, "--ledger", tsLedger]),
      runPy(pyBox, [...args, "--ledger", pyLedger]),
    ];
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.deepEqual(readGates(tsLedger), readGates(pyLedger));
    assert.deepEqual(readLedger(tsLedger), readLedger(pyLedger));
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});
