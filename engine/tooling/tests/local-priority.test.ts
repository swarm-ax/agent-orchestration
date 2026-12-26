import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { localWorkerCap, lowerPriorityLocally } from "../local-priority.ts";

function priorityAt(current: number) {
  const calls: [number, number][] = [];
  return {
    calls,
    getPriority: () => current,
    setPriority: (pid: number, value: number) => {
      calls.push([pid, value]);
    },
  };
}

function unsetCI(t: TestContext): void {
  const ci = process.env["CI"];
  delete process.env["CI"];
  t.after(() => {
    if (ci !== undefined) process.env["CI"] = ci;
  });
}

void test("CI skips the priority change", () => {
  const priority = priorityAt(0);
  lowerPriorityLocally("false", priority);
  assert.deepEqual(priority.calls, []);
});

void test("local tooling sets nice 10 once", () => {
  const priority = priorityAt(0);
  lowerPriorityLocally("", priority);
  assert.deepEqual(priority.calls, [[0, 10]]);
});

void test("an unset CI variable enables nice 10", (t) => {
  unsetCI(t);
  const priority = priorityAt(0);
  lowerPriorityLocally(undefined, priority);
  assert.deepEqual(priority.calls, [[0, 10]]);
});

void test("local tooling preserves a higher nice value", () => {
  const priority = priorityAt(15);
  lowerPriorityLocally("", priority);
  assert.deepEqual(priority.calls, [[0, 15]]);
});

void test("priority changes are best effort", () => {
  assert.doesNotThrow(() =>
    lowerPriorityLocally("", {
      getPriority: () => 0,
      setPriority: () => {
        throw new Error("unavailable");
      },
    }),
  );
});

void test("CI preserves the default worker count", () => {
  assert.equal(localWorkerCap(8, undefined, "true"), 8);
});

void test("local tooling caps default workers at two", () => {
  assert.equal(localWorkerCap(8, undefined, ""), 2);
});

void test("an unset CI variable caps default workers at two", (t) => {
  unsetCI(t);
  assert.equal(localWorkerCap(8, undefined, undefined), 2);
});

void test("the local cap preserves smaller defaults", () => {
  assert.equal(localWorkerCap(1, undefined, ""), 1);
});

void test("an explicit local worker count can exceed two", () => {
  assert.equal(localWorkerCap(8, 6, ""), 6);
});
