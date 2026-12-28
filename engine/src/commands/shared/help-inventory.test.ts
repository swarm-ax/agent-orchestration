import assert from "node:assert/strict";
import test from "node:test";

import contract from "../../../contracts/cli-v1.json" with { type: "json" };
import { helpText } from "./help.ts";

// These commands were retired by retire-decision-20261225.md. ledger-check itself remains.
const retired = new Set([
  "correct-identity",
  "export-sessions",
  "rebalance",
  "runtime-evidence",
  "schedule-codex",
]);

void test("all outstanding contract help has an explicit owner or deferral", () => {
  const missing = Object.keys(contract.orch).filter(
    (command) =>
      !retired.has(command) && helpText(command, ["--help"], { LC_ALL: "C" }) === undefined,
  );
  assert.deepEqual(missing, [
    // Value-taking aliases render differently across Python versions; defer until modelled.
    "board",
    "decide",
    "failure",
    "plan",
    "policy",
    "prod-check",
    "report",
    // Owned by Lane 5.
    "review-round",
    // Value-taking aliases render differently across Python versions; defer until modelled.
    "scope",
    "usage",
    "worktrees",
  ]);
});
