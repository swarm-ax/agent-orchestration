import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

await test("an empty XDG_STATE_HOME falls back to the home state directory", () => {
  assert.ok(
    budgetFile({ XDG_STATE_HOME: "" }).endsWith(
      "/.local/state/agent-orchestration/evals/budget.json",
    ),
  );
  assert.ok(budgetFile({ XDG_STATE_HOME: "" }).startsWith("/"));
});

await test("a corrupt budget file stops the run instead of resetting the count", () => {
  const path = scratch();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{trunc");
  assert.throws(() => reserve(path, 1, 10), action);
  writeFileSync(path, JSON.stringify({ month: "2026-12" }));
  assert.throws(() => reserve(path, 1, 10), action);
});

await test("a negative stored count is not a budget file", () => {
  const path = scratch();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ month: "2026-12", used: -1 }));
  assert.throws(() => reserve(path, 11, 10, new Date("2026-12-05T00:00:00Z")), action);
});

await test("staging never touches another file that sits next to the budget file", () => {
  const path = scratch();
  mkdirSync(dirname(path), { recursive: true });
  const neighbour = `${path}.${process.pid}`;
  writeFileSync(neighbour, "keep");
  reserve(path, 1, 10);
  assert.equal(readFileSync(neighbour, "utf8"), "keep");
});

await test("a stored month that is not YYYY-MM is a corrupt file, not a new month", () => {
  const path = scratch();
  mkdirSync(dirname(path), { recursive: true });
  for (const month of ["2026-12 ", "2026-1\t", "2026-13", "26-12", "2026-12-01", "abcd-ef"]) {
    writeFileSync(path, JSON.stringify({ month, used: 10 }));
    assert.throws(() => reserve(path, 1, 10, new Date("2026-12-05T00:00:00Z")), action);
  }
});

await test("a held lock makes a reservation wait and then fail with the next action, and a released one is free", () => {
  const dir = mkdtempSync(join(tmpdir(), "evals-lock-"));
  const path = join(dir, "budget.json");
  mkdirSync(`${path}.lock`);
  assert.throws(() => reserve(path, 1, 10, new Date("2026-06-15T00:00:00Z"), 100), action);
  rmdirSync(`${path}.lock`);
  assert.equal(reserve(path, 1, 10, new Date("2026-06-15T00:00:00Z"), 100), 1);
  assert.equal(existsSync(`${path}.lock`), false);
});

await test("the month is read after the lock is held", () => {
  const path = scratch();
  let seen = false;
  reserve(path, 1, 10, () => {
    seen = existsSync(`${path}.lock`);
    return new Date("2026-12-05T00:00:00Z");
  });
  assert.ok(seen);
});
