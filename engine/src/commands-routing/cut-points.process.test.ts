import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
  assertLinearizable,
  assertLiveness,
  cutsNear,
  runCutPointMatrix,
} from "../../tooling/concurrency/cut-points.ts";
import * as gate from "../../tooling/concurrency/gate-sandbox.ts";
import { runSelect } from "./entry.ts";

const { setup, cleanup } = gate.gateSandboxes();
after(cleanup);

function select(state: gate.GateState): gate.Answer {
  const task = ["--complexity", "standard", "--risk", "low", "--ref", gate.PULL];
  const review = ["--role", "reviewer", "--implementer", "claude-opus-5-5", "--run-id", "turn-1"];
  const { work, assets, env } = state;
  return gate.settled(
    state,
    runSelect([...review, ...task, "--available", "codex:gpt-6-2-sol"], {
      cwd: work,
      assetsPath: assets,
      repoRoot: work,
      env,
    }),
  );
}

for (const [name, mutate, pick] of [
  ["M1 ledger noise", gate.m1Create, cutsNear(gate.LEDGER_CUTS, 0, 1)],
  ["M2 ledger rotation", gate.m2Rotate, cutsNear(gate.LEDGER_CUTS, 1, 0)],
  ["M4 sibling Git noise", gate.m4Sibling, cutsNear(gate.CONFIG_CUTS, 1, 0)],
  ["M5 unrelated assets noise", gate.m5Assets, cutsNear(gate.ASSETS_CUTS, 1, 0)],
] as const) {
  void test(`select picks a reviewer through ${name}`, () => {
    const report = runCutPointMatrix(
      setup(() => ""),
      select,
      mutate,
      pick,
    );
    gate.assertHooksCovered(report, true);
    assert.ok(gate.passed(report.before));
    assertLiveness(report);
    assertLinearizable(report);
  });
}
