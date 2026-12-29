import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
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

function land(state: gate.GateState, risk = "low"): gate.Answer {
  const target = ["--ref", "task-7", "--risk", risk, "--base", state.base];
  const files = ["--repo-dir", state.work, "--assets", state.assets, "--ledger", state.ledger];
  return gate.settled(
    state,
    landCheckCmd([...target, ...files], { cwd: state.work, env: state.env }),
  );
}

const approve = (state: gate.GateState) => land(state);

for (const [name, mutate, pick] of [
  ["M1 ledger noise", gate.m1Create, cutsNear(gate.LEDGER_CUTS, 0, 1)],
  ["M2 ledger rotation", gate.m2Rotate, cutsNear(gate.LEDGER_CUTS, 1, 0)],
  ["M4 sibling Git noise", gate.m4Sibling, cutsNear(gate.CONFIG_CUTS, 1, 1)],
  ["M5 unrelated assets noise", gate.m5Assets, cutsNear(gate.ASSETS_CUTS, 1, 0)],
] as const) {
  void test(`land-check approves through ${name}`, () => {
    const report = runCutPointMatrix(setup(gate.roundRow), approve, mutate, pick);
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
    const report = runCutPointMatrix(setup(gate.roundRow), approve, mutate, pick);
    assert.ok(gate.passed(report.before) && !gate.passed(report.after));
    assertSafety(report, gate.passed);
  });
}

const UNNUMBERED = [
  "preferences:\n  review:\n    cross_family_high_risk: false",
  "providers:\n  - id: codex\n    status: ok\n",
].join("\n");

void test("land-check never approves over an M6 followup in assets without numbers", () => {
  const unnumbered = () => {
    const box = setup(gate.roundRow)();
    writeFileSync(box.state.assets, UNNUMBERED);
    return box;
  };
  const highRisk = (state: gate.GateState) => land(state, "high");
  const pick = untilLocked(cutsNear(gate.ASSETS_CUTS, 1, 1));
  const report = runCutPointMatrix(unnumbered, highRisk, gate.m6Followup, pick);
  assert.ok(gate.passed(report.before));
  assert.ok(report.after.ok && report.after.value.exitCode === 3);
  assert.ok(report.runs.some((run) => run.cutPoint.op === "sqlite.exec:after"));
  assertSafety(report, gate.passed);
});
