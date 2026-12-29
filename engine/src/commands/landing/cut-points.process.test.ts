import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
  assertLinearizable,
  assertLiveness,
  assertSafety,
  cutsNear,
  runCutPointMatrix,
  untilLocked,
} from "../../../tooling/concurrency/cut-points.ts";
import * as gate from "../../../tooling/concurrency/gate-sandbox.ts";
import { landCheckCmd } from "./entry-p9b.ts";

const { setup, cleanup } = gate.gateSandboxes();
after(cleanup);

function land(state: gate.GateState): gate.Answer {
  const target = ["--ref", "task-7", "--risk", "low", "--base", state.base];
  const files = ["--repo-dir", state.work, "--assets", state.assets, "--ledger", state.ledger];
  return gate.settled(
    state,
    landCheckCmd([...target, ...files], { cwd: state.work, env: state.env }),
  );
}

for (const [name, mutate, pick] of [
  ["M1 ledger noise", gate.m1Create, cutsNear(gate.LEDGER_CUTS, 0, 1)],
  ["M2 ledger rotation", gate.m2Rotate, cutsNear(gate.LEDGER_CUTS, 1, 0)],
  ["M4 sibling Git noise", gate.m4Sibling, cutsNear(gate.CONFIG_CUTS, 1, 1)],
  ["M5 unrelated assets noise", gate.m5Assets, cutsNear(gate.ASSETS_CUTS, 1, 0)],
] as const) {
  void test(`land-check approves through ${name}`, () => {
    const report = runCutPointMatrix(setup(gate.roundRow), land, mutate, pick);
    gate.assertHooksCovered(report, true);
    assert.ok(gate.passed(report.before));
    assertLiveness(report);
    assertLinearizable(report);
  });
}

for (const [name, mutate, target] of [
  ["blocking finding", gate.m6Finding, gate.LEDGER_CUTS],
  ["moved HEAD", gate.m6Head, gate.HEAD_CUTS],
] as const) {
  void test(`land-check never approves over an M6 ${name}`, () => {
    const pick = untilLocked(cutsNear(target, 0, 1));
    const report = runCutPointMatrix(setup(gate.roundRow), land, mutate, pick);
    assert.ok(gate.passed(report.before) && !gate.passed(report.after));
    assertSafety(report, gate.passed);
  });
}
