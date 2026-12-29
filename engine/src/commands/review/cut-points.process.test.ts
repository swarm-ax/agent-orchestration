import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  assertLinearizable,
  assertLiveness,
  assertSafety,
  cutsNear,
  runCutPointMatrix,
  untilLocked,
  type CutPointOutcome,
} from "../../../tooling/concurrency/cut-points.ts";
import * as gate from "../../../tooling/concurrency/gate-sandbox.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { runScopeCommand } from "./scope-cli.ts";

const { setup, cleanup } = gate.gateSandboxes();
after(cleanup);

const files = (state: gate.GateState) => ["--assets", state.assets, "--ledger", state.ledger];
const range = (state: gate.GateState) => ["--base", state.base, "--head", state.head];

const PASS = ["--result", "clean", "--evidence", "unit:passed", "--implementer", "claude-opus-5-5"];
const REVIEW = [...PASS, "--reviewer", "codex:gpt-6-2-sol@high"];

function round(state: gate.GateState, turn: readonly string[]): gate.Answer {
  const target = ["--ref", gate.PULL, "--run-id", "round-1", "--repo-dir", state.work];
  const args = [...target, ...files(state), ...turn];
  const result = runReviewRoundCommand(args, { cwd: state.work, env: state.env });
  const active = existsSync(state.ledger) ? readFileSync(state.ledger, "utf8") : "";
  const archived = readdirSync(state.home)
    .filter((name) => name.includes(".archive-"))
    .map((name) => readFileSync(join(state.home, name), "utf8"));
  const recorded = [active, ...archived].join("").includes('"run_id":"round-1"');
  assert.equal(recorded, result.status === "handled");
  return gate.settled(state, result);
}
const selfReview = (state: gate.GateState) => round(state, ["--self"]);
const review = (state: gate.GateState) => round(state, [...range(state), ...REVIEW]);

function scope(state: gate.GateState): gate.Answer {
  const author = ["--author", gate.RUNG, "--author-role", "implementer"];
  const args = ["--ref", "task-7", ...range(state), ...author, ...files(state)];
  const context = { cwd: state.work, env: state.env, home: state.home };
  return gate.settled(state, runScopeCommand(args, context));
}

for (const [name, mutate, pick] of [
  ["M1 creation", gate.m1Create, cutsNear(gate.LEDGER_CUTS, 3, 0)],
  ["M4 sibling branch", gate.m4Sibling, cutsNear(gate.CONFIG_CUTS, 1, 1)],
] as const) {
  void test(`review-round records through ${name}`, () => {
    const report = runCutPointMatrix(setup(), selfReview, mutate, pick);
    gate.assertHooksCovered(report, true);
    assert.ok(gate.passed(report.before));
    assertLiveness(report);
    assertLinearizable(report);
  });
}

void test("review-round records or defers cleanly under M2 rotation", () => {
  const pick = cutsNear(gate.LEDGER_CUTS, 2, 1);
  gate.assertRotationSafe(
    runCutPointMatrix(
      setup(() => ""),
      selfReview,
      gate.m2Rotate,
      pick,
    ),
  );
});

const approved = (outcome: CutPointOutcome<gate.Answer>): boolean =>
  outcome.ok &&
  outcome.value.exitCode === 0 &&
  outcome.value.stdout.includes("action: review complete");

void test("review-round never records a pass on a policy M6 changed before the lock", () => {
  const pick = untilLocked(cutsNear(gate.POLICY_CUTS, 0, 1));
  const report = runCutPointMatrix(setup(), review, gate.m6Policy, pick);
  assert.ok(approved(report.before) && !approved(report.after));
  assertSafety(report, approved);
});

void test("scope records through M1 creation, M2 rotation and M4 sibling noise", () => {
  for (const [mutate, target] of [
    [gate.m1Create, gate.LEDGER_CUTS],
    [gate.m2Rotate, gate.LEDGER_CUTS],
    [gate.m4Sibling, gate.CONFIG_CUTS],
  ] as const) {
    const report = runCutPointMatrix(setup(), scope, mutate, cutsNear(target, 2, 1));
    gate.assertHooksCovered(report, true);
    assertLiveness(report);
    assertLinearizable(report);
  }
});
