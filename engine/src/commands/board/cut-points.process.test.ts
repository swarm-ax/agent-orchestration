import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  assertLinearizable,
  assertLiveness,
  cutsNear,
  runCutPointMatrix,
  runPersistentMutation,
} from "../../../tooling/concurrency/cut-points.ts";
import * as gate from "../../../tooling/concurrency/gate-sandbox.ts";
import { runBoard } from "./entry.ts";

const { setup, cleanup } = gate.gateSandboxes();
after(cleanup);

function board(state: gate.GateState): gate.Answer {
  const { work, home, assets, env } = state;
  const args = ["--mine", "owner-1", "--plans-dir", join(home, "plans"), "--now", gate.NOW];
  const vars = { PATH: env["PATH"], HOME: home, LANG: env["LANG"] };
  return gate.settled(state, runBoard(args, { cwd: work, assetsPath: assets, home, env: vars }));
}

for (const [name, mutate] of [
  ["M1 first creation", gate.m1Create],
  ["M3 unrelated plan rewrite", gate.m3Plan],
] as const) {
  void test(`board --mine reports through ${name}`, () => {
    const report = runCutPointMatrix(setup(), board, mutate, cutsNear(gate.HOME_CUTS, 2, 1));
    gate.assertHooksCovered(report, true);
    assert.ok(gate.passed(report.before));
    assertLiveness(report);
    assertLinearizable(report);
  });
}

void test("board --mine reports or defers cleanly under M2 rotation", () => {
  const report = runCutPointMatrix(setup(), board, gate.m2Rotate, cutsNear(gate.HOME_CUTS, 2, 1));
  gate.assertRotationSafe(report);
});

void test("board --mine defers after one reread while plans keep changing", () => {
  const once = runPersistentMutation(setup(), board, () => {}, 1_000);
  const churned = runPersistentMutation(setup(), board, gate.m3Plan, 1_000);
  assert.ok(once.outcome.ok && gate.passed(once.outcome));
  assert.ok(!churned.outcome.ok);
  assert.equal(churned.outcome.message, "a plan changed while the board was read");
  assert.ok(churned.mutations > once.mutations && churned.mutations < 3 * once.mutations);
});
