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
