import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { after, test } from "node:test";

import {
  assertLinearizable,
  assertLiveness,
  assertSafety,
  cutsNear,
  runCutPointMatrix,
  runPersistentMutation,
  untilLocked,
} from "../../tooling/concurrency/cut-points.ts";
import * as gate from "../../tooling/concurrency/gate-sandbox.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";

const { setup, cleanup } = gate.gateSandboxes();
after(cleanup);
const SUBJECT = {
  repo: "orchard",
  ref: cleanRef(gate.PULL),
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "acme/orchard",
    kind: "pr",
    item_id: "7",
    proof: { fetch: "github.com/acme/orchard" },
  },
};
const receipt = (): string =>
  gate.rowLine({
    event: "select-receipt",
    ts: "2026-12-25T11:00:00+00:00",
    ...SUBJECT,
    run_id: "turn-1",
    role: "reviewer",
    complexity: "standard",
    risk: "low",
    rubric: null,
    rung: gate.RUNG,
    service_tier: "default",
    candidates: [gate.RUNG],
    provider_instance: "claude",
    score_breakdown: { [gate.RUNG]: { capability: 2, measured_cost: [1, 2.5] } },
    provisional: false,
    task_shape: "x",
    quota_reason_mask: 0,
    host_id: "h",
    skill_version: "1.0.0",
    idempotency_key: "0".repeat(32),
  });
const roundOf = (run: string): string =>
  gate.rowLine({
    event: "review-round",
    ts: "2026-12-25T11:30:00+00:00",
    ...SUBJECT,
    run_id: run,
    round: 1,
    outcome: "findings",
  });

function dispatch(state: gate.GateState): gate.Answer {
  const chosen = ["--ref", gate.PULL, "--selection", "turn-1", "--now", gate.NOW];
  const worker = ["--worker-run", "worker-1", "--provider", "claude", "--service-tier", "default"];
  const { work, assets, env } = state;
  return gate.settled(
    state,
    runDispatchCheck([...chosen, ...worker, "--model", "claude-opus-5-5", "--effort", "high"], {
      cwd: work,
      assetsPath: assets,
      repoRoot: work,
      env,
    }),
  );
}

for (const [name, mutate, target] of [
  ["M1 ledger noise", gate.m1Create, gate.LEDGER_CUTS],
  ["M2 ledger rotation", gate.m2Rotate, gate.LEDGER_CUTS],
  ["M4 sibling Git noise", gate.m4Sibling, gate.CONFIG_CUTS],
  ["M5 unrelated assets noise", gate.m5Assets, gate.ASSETS_CUTS],
] as const) {
  void test(`dispatch-check verifies through ${name}`, () => {
    const report = runCutPointMatrix(setup(receipt), dispatch, mutate, cutsNear(target, 1, 1));
    gate.assertHooksCovered(report, true);
    assert.ok(gate.passed(report.before));
    assertLiveness(report);
    assertLinearizable(report);
  });
}

void test("dispatch-check never verifies a receipt M6 duplicated before the lock", () => {
  const pick = untilLocked(cutsNear(gate.LEDGER_CUTS, 1, 1));
  const duplicate = ({ ledger }: gate.GateState) => appendFileSync(ledger, receipt());
  const report = runCutPointMatrix(setup(receipt), dispatch, duplicate, pick);
  assert.ok(gate.passed(report.before) && !gate.passed(report.after));
  assertSafety(report, gate.passed);
});

void test("dispatch-check gives up under persistent same-PR rounds", () => {
  const churn = ({ ledger }: gate.GateState, _root: string, at: number) =>
    appendFileSync(ledger, roundOf(`churn-${at}`));
  const { outcome } = runPersistentMutation(setup(receipt), dispatch, churn, 4_000);
  assert.ok(!outcome.ok);
  assert.match(outcome.message, gate.LEDGER_CHANGED);
});
