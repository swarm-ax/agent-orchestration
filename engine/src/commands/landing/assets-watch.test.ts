import assert from "node:assert/strict";
import { test } from "node:test";

import { sameLandingAssets } from "./forge/effect-guard.ts";

const POLICY = "preferences:\n  review:\n    max_rounds: 2\n";

void test("only metadata that landing never reads may change under a decision", () => {
  const cases: [string, string, string, boolean][] = [
    ["added updated line", POLICY, `updated: 2026-12-25\n${POLICY}`, true],
    ["changed updated line", `updated: 1\n${POLICY}`, `updated: 2026-12-25\n${POLICY}`, true],
    ["changed policy", POLICY, POLICY.replace("2", "3"), false],
    ["int to float", POLICY, POLICY.replace("2", "2.0"), false],
    ["metadata hides a float", POLICY, `updated: 1\n${POLICY.replace("2", "2.0")}`, false],
    ["unparseable text", POLICY, "preferences: [", false],
  ];
  for (const [label, decided, now, same] of cases)
    assert.equal(sameLandingAssets(decided, now), same, label);
});
