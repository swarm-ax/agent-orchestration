import assert from "node:assert/strict";
import test from "node:test";

import {
  ASSETS,
  NOW,
  PAIR_CLAUDE,
  PAIR_CODEX,
  makeSandbox,
  readGates,
  readLedger,
  runPy,
  runTs,
} from "./defer-gate-fixture.process.test.ts";

const cases = [
  {
    name: "orchestrator pool cap replaces top provider with uncapped provider",
    args: [
      "--ref",
      "orch-cap-switch",
      "--role",
      "orchestrator",
      "--coordination",
      "1",
      "--available",
      `${PAIR_CLAUDE},${PAIR_CODEX}`,
      "--pool-busy",
      "codex=2",
    ],
    exit: 5,
  },
  {
    name: "orchestrator pool cap queues when only provider is at cap",
    args: [
      "--ref",
      "orch-cap-queue",
      "--role",
      "orchestrator",
      "--coordination",
      "1",
      "--available",
      PAIR_CODEX,
      "--pool-busy",
      "codex=2",
    ],
    exit: 0,
  },
  {
    name: "orchestrator pool busy below cap keeps original pick",
    args: [
      "--ref",
      "orch-cap-below",
      "--role",
      "orchestrator",
      "--coordination",
      "1",
      "--available",
      `${PAIR_CLAUDE},${PAIR_CODEX}`,
      "--pool-busy",
      "codex=1",
    ],
    exit: 5,
  },
];

for (const c of cases)
  void test(`defer-gate-choice orchestrator pool cap: ${c.name}`, () => {
    const args = [...c.args, "--now", NOW];
    const tsBox = makeSandbox({ assets: ASSETS });
    const pyBox = makeSandbox({ assets: ASSETS });
    const ts = runTs(tsBox, args);
    const py = runPy(pyBox, args);
    assert.equal(ts.kind, "handled", `expected handled, got: ${JSON.stringify(ts)}`);
    assert.equal(ts.exitCode, c.exit);
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.deepEqual(readLedger(tsBox.ledgerPath), readLedger(pyBox.ledgerPath));
    assert.deepEqual(readGates(tsBox.ledgerPath), readGates(pyBox.ledgerPath));
  });

const tiedResetAssets = [
  "version: 1",
  "providers:",
  "  - id: claude-a",
  "    status: ok",
  "    resets: 7d",
  "  - id: claude-b",
  "    status: ok",
  "    resets: 5h",
  "",
].join("\n");

const tiedIsoAssets = [
  "version: 1",
  "providers:",
  "  - id: claude-a",
  "    status: ok",
  "    resets: 2026-12-30T12:00:00+00:00",
  "    renews: 2026-12-30T12:00:00+00:00",
  "  - id: claude-b",
  "    status: ok",
  "    resets: 2026-12-29T18:00:00+00:00",
  "    renews: 2026-12-29T18:00:00+00:00",
  "",
].join("\n");

for (const [label, assets] of [
  ["relative resets 7d vs 5h", tiedResetAssets],
  ["explicit ISO resets and renews", tiedIsoAssets],
] as const)
  for (const coord of ["0", "1", "2"])
    void test(`defer-gate-choice orchestrator pool cap tied reset defers: ${label}, coordination ${coord}`, () => {
      const args = [
        "--ref",
        "orch-cap-tie",
        "--role",
        "orchestrator",
        "--coordination",
        coord,
        "--available",
        "claude-a:claude-opus-5-5,claude-b:claude-opus-5-5",
        "--pool-busy",
        "claude-a=3,claude-b=2",
        "--now",
        NOW,
      ];
      const tsBox = makeSandbox({ assets });
      const ts = runTs(tsBox, args);
      assert.equal(ts.kind, "defer", `expected defer, got: ${JSON.stringify(ts)}`);
      assert.deepEqual(readLedger(tsBox.ledgerPath), []);
      assert.equal(readGates(tsBox.ledgerPath), null);
    });

const threePoolTieAssets = [
  "version: 1",
  "providers:",
  "  - id: claude-a",
  "    status: ok",
  "    policy: spend-first",
  "  - id: claude-b",
  "    status: ok",
  "    resets: 7d",
  "  - id: claude-c",
  "    status: ok",
  "    resets: 5h",
  "",
].join("\n");

const fourPoolFreeTieAssets = [
  "version: 1",
  "providers:",
  "  - id: claude-cap",
  "    status: ok",
  "    policy: ending",
  "  - id: claude-a",
  "    status: ok",
  "    policy: spend-first",
  "  - id: claude-b",
  "    status: ok",
  "    resets: 7d",
  "  - id: claude-c",
  "    status: ok",
  "    resets: 5h",
  "",
].join("\n");

for (const [label, assets, available, poolBusy] of [
  [
    "3 pools: spend-first leader, tied alternatives 7d vs 5h",
    threePoolTieAssets,
    "claude-a:claude-opus-5-5,claude-b:claude-opus-5-5,claude-c:claude-opus-5-5",
    "claude-b=2",
  ],
  [
    "4 pools: free substitution with tied alternatives 7d vs 5h",
    fourPoolFreeTieAssets,
    "claude-cap:claude-opus-5-5,claude-a:claude-opus-5-5,claude-b:claude-opus-5-5,claude-c:claude-opus-5-5",
    "claude-cap=2",
  ],
] as const)
  for (const coord of ["0", "1", "2"])
    void test(`defer-gate-choice orchestrator pool cap non-leader tie defers: ${label}, coordination ${coord}`, () => {
      const args = [
        "--ref",
        "orch-cap-nonleader-tie",
        "--role",
        "orchestrator",
        "--coordination",
        coord,
        "--available",
        available,
        "--pool-busy",
        poolBusy,
        "--now",
        NOW,
      ];
      const tsBox = makeSandbox({ assets });
      const ts = runTs(tsBox, args);
      assert.equal(ts.kind, "defer", `expected defer, got: ${JSON.stringify(ts)}`);
      assert.equal(ts.reason, "pool caps need Python");
      assert.deepEqual(readLedger(tsBox.ledgerPath), []);
      assert.equal(readGates(tsBox.ledgerPath), null);
    });
