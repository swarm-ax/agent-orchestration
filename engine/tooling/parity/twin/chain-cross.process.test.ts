// Control 5: verify chained cross-engine twin replay has zero permission divergences,
// zero second-order false passes, zero writes before defer, and exact output/ledger parity.
import assert from "node:assert/strict";
import test from "node:test";

import { buildScenarios, runCrossChain } from "./chain-cross.ts";

void test("Control 5 scenarios cover both directions and all required row features", () => {
  const scenarios = buildScenarios();
  const dirs = new Set(scenarios.map((s) => s.direction));
  assert.deepEqual([...dirs].sort(), ["py->ts->py", "ts->py->ts"]);
  const features = new Set(scenarios.flatMap((s) => s.features));
  for (const needed of [
    "paths",
    "inherited-risk",
    "post_cap_fix_review=once",
    "--delta-from",
    "--resolves",
    "--adjudicate",
    "C1/C2",
  ]) {
    assert.ok(features.has(needed), `missing feature ${needed}`);
  }
});

void test(
  "Control 5 chained cross-engine replay matches all-Python twin",
  { timeout: 120_000 },
  () => {
    const results = runCrossChain();
    const bad = results.filter(
      (r) =>
        r.permissionDivergence ||
        r.secondOrderFalsePass ||
        r.wroteBeforeDefer ||
        r.diffs.length > 0,
    );
    assert.deepEqual(
      bad,
      [],
      `Control 5 divergences:\n${bad.map((r) => `${r.scenario}/${r.label} (${r.engine}): crossed=${r.crossedExit} twin=${r.twinExit} perm=${r.permissionDivergence} falsePass=${r.secondOrderFalsePass} wbd=${r.wroteBeforeDefer} diffs=${r.diffs.join(",")}`).join("\n")}`,
    );
  },
);
