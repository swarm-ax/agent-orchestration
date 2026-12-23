// `_execute_one_call` under --wait-checks: the backoff loop, the deadline, the bounded landing lock,
// and the GitHub queue's base check.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { LandArgs } from "../command.ts";
import { LandingRetry } from "./entry.ts";
import type { ForgeCallOptions } from "./entry.ts";
import { A, dict, execute, GITHUB, H, PASSED, RANGE } from "./once-fakes.test.ts";

const WAITING: LandArgs = { ...A, wait_checks: true, _wait_checks_deadline: 100 };
const PENDING = dict({
  ...RANGE,
  checks: [dict({ name: "ci", required: true, status: "pending" })],
});
const sleeps = (events: readonly (readonly unknown[])[]) =>
  events.filter((event) => event[0] === "sleep").map((event) => event[1]);
const hold = (detail: string) => ({
  rc: 3,
  action: "hold landing; " + detail,
  recorded: "checks-pending",
  lastReason: "checks-pending",
  withoutInputs: true,
  recovery: "orch.py land-check --retry",
});
const waitFor = (names: string) =>
  `wait for required checks on ${H}, then rerun this command (pending: ${names})`;

void test("O12: pending checks wait, then the next attempt queues checking before the enqueue", () => {
  let reads = 0;
  const run = execute(
    WAITING,
    { useQueue: true },
    {
      forge: (operation: string) => {
        if (operation === "read") return ++reads === 1 ? PENDING : dict(RANGE);
        return operation === "status" ? dict({ status: "not admitted" }) : dict(RANGE);
      },
    },
  );
  assert.deepEqual(run.got, PASSED);
  assert.deepEqual(sleeps(run.events), [5]);
  const queued = run.forges.filter(([operation]) => operation === "queue");
  assert.deepEqual(
    queued.map(([, options]) => options.mergeQueueChecks),
    ["before-enqueue"],
  );
  // The deadline reaches the lock, the recheck and every forge call.
  assert.ok(run.events.some((event) => event[0] === "try"));
  assert.ok(run.events.some((event) => event[0] === "recheck" && event[2] === 100));
  assert.ok(run.forges.every(([, options]) => options.deadline === 100));
});

void test("O12: the delay doubles up to its ceiling", () => {
  let reads = 0;
  const run = execute(
    { ...WAITING, _wait_checks_deadline: 1000 },
    { useQueue: true },
    {
      forge: (operation: string) => {
        if (operation === "read") return ++reads <= 4 ? PENDING : dict(RANGE);
        return operation === "status" ? dict({ status: "not admitted" }) : dict(RANGE);
      },
    },
  );
  assert.deepEqual(run.got, PASSED);
  assert.deepEqual(sleeps(run.events), [5, 10, 20, 30]);
});

void test("O13: a deadline that passes while waiting holds with the pending checks", () => {
  const run = execute(
    { ...WAITING, _wait_checks_deadline: 3 },
    { useQueue: true },
    {
      forge: (operation: string) =>
        operation === "status" ? dict({ status: "not admitted" }) : PENDING,
    },
  );
  assert.deepEqual(run.got, hold(waitFor("ci")));
  assert.deepEqual(sleeps(run.events), [3]);
  // Without --wait-checks the first pending check holds at once.
  const once = execute(
    A,
    { useQueue: true },
    {
      forge: (operation: string) =>
        operation === "status" ? dict({ status: "not admitted" }) : PENDING,
    },
  );
  assert.deepEqual(once.got, hold(waitFor("ci")));
  assert.deepEqual(sleeps(once.events), []);
});

void test("O14: a landing lock that stays taken until the deadline holds as pending checks", () => {
  const run = execute({ ...WAITING, _wait_checks_deadline: 0.1 }, {}, { lock: () => false });
  assert.deepEqual(run.got, hold(waitFor("required checks")));
  assert.deepEqual(
    run.events.map((event) => event[0]),
    ["try", "sleep", "try", "sleep", "try"],
  );
});

void test("O17: a GitHub queue that may advance its base checks the live base", () => {
  const outcomes: unknown[] = [];
  const verify = (operation: string, _a: LandArgs, options: ForgeCallOptions) => {
    if (operation !== "queue") return dict(RANGE);
    for (const base of [RANGE["base"], "not a commit"])
      try {
        outcomes.push(options.verifyBase?.(base ?? null, null));
      } catch (error) {
        outcomes.push(error);
      }
    return dict(RANGE);
  };
  const run = execute(GITHUB, { useQueue: true }, { forge: verify });
  assert.deepEqual(run.got, PASSED);
  // This world has no policy blobs, so even the reviewed base fails the check, as in Python.
  const [same, moved] = outcomes;
  assert.ok(same instanceof LandingRetry);
  assert.equal(same.message, "target policy blob could not be verified before execution");
  assert.ok(moved instanceof LandingRetry);
  assert.ok(moved.message.endsWith(" before execution"), moved.message);
  // A merged-result check, a merge or an executable adapter keeps the base as reviewed.
  for (const [a, input] of [
    [GITHUB, { useQueue: true, inputs: { merged_result_check: "ci/merged" } }],
    [GITHUB, {}],
    [A, { useQueue: true }],
  ] as const) {
    const plain = execute(a, input);
    assert.ok(plain.forges.every(([, options]) => options.verifyBase === undefined));
  }
});
