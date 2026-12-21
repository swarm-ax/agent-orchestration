import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { budgetFile, monthlyTrials, reserve } from "./budget.ts";

const action = (error: unknown) => error instanceof Error && error.message.startsWith("action: ");
const scratch = () => join(mkdtempSync(join(tmpdir(), "evals-budget-")), "state/budget.json");

await test("the cap defaults to 600 and rejects anything but a bounded integer", () => {
  assert.equal(monthlyTrials({}), 600);
  assert.equal(monthlyTrials({ AO_EVALS_MONTHLY_TRIALS: "0" }), 0);
  for (const bad of ["x", "-1", "1.5", "2000000"])
    assert.throws(() => monthlyTrials({ AO_EVALS_MONTHLY_TRIALS: bad }), action);
});

await test("the budget file follows XDG_STATE_HOME", () => {
  assert.equal(budgetFile({ XDG_STATE_HOME: "/s" }), "/s/agent-orchestration/evals/budget.json");
});

await test("reservations accumulate within a UTC month, reset in the next and stop at the cap", () => {
  const path = scratch();
  const june = new Date("2026-12-10T00:00:00Z");
  assert.equal(reserve(path, 100, 150, june), 100);
  assert.throws(() => reserve(path, 51, 150, june), action);
  assert.equal(reserve(path, 50, 150, june), 150);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { month: "2026-12", used: 150 });
  assert.equal(reserve(path, 120, 150, new Date("2027-01-01T00:00:00Z")), 120);
});

await test("a cap of zero disables the evals", () => {
  assert.throws(() => reserve(scratch(), 1, 0), action);
});
