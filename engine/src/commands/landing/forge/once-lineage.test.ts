// CRA final audit P2-A: a direct one-call merge closes the PR's lineage once the landing lock is
// released, and no closing failure turns a standing merge into an error.
import assert from "node:assert/strict";
import { test } from "node:test";

import { executeOneCall, PyValueError, type ClosingPorts, type OneCallPorts } from "./entry.ts";
import { A, ADMISSION, B, dict, H, ISSUES, PASSED, RANGE, REF, setup } from "./once-fakes.test.ts";
import type { Script } from "./once-fakes.test.ts";

function run(script: Script = {}, failure = "", useQueue = false) {
  const fakes = setup(script);
  const calls: unknown[] = [];
  const closing: ClosingPorts = {
    reviewRows: () => {
      if (failure === "rows") throw new Error("private details");
      return [{ event: "review-round", ref: REF, repo: "demo", head: H }];
    },
    recorder: {
      record: (c) => {
        calls.push([c.prRef, c.head, c.base, ...c.linkedIssues]);
        fakes.events.push(["closing"]);
        if (failure === "record") throw new Error("private details");
        return undefined;
      },
    },
  };
  const { locks } = fakes.ports;
  const ports: OneCallPorts = {
    ...fakes.ports,
    closing,
    locks: {
      ...locks,
      lock: (path, work) => {
        const result = locks.lock(path, work);
        fakes.events.push(["unlocked"]);
        return result;
      },
    },
  };
  const input = {
    current: dict(RANGE),
    useQueue,
    attestation: null,
    inputs: { merged_result_check: null },
    admission: ADMISSION,
  };
  const got = executeOneCall(ports, { ...A }, input);
  return { ...fakes, calls, got };
}

const names = (events: readonly (readonly unknown[])[]) => events.map((event) => event[0]);

void test("a direct one-call merge closes the reviewed range after the unlock", () => {
  const { got, calls, events, lines } = run();
  assert.deepEqual(got, PASSED);
  assert.deepEqual(calls, [[REF, H, B, ...ISSUES]]);
  assert.ok(names(events).lastIndexOf("unlocked") < names(events).indexOf("closing"));
  assert.equal(lines.at(-1), "merged");
});

void test("a closing or advice failure keeps the one-call merge", () => {
  for (const failure of ["rows", "record"]) {
    const { got, lines } = run({}, failure);
    assert.deepEqual(got, PASSED, failure);
    assert.equal(lines.at(-1), "merged", failure);
    assert.ok(
      lines.some((line) => line.startsWith("note: PR lineage not recorded")),
      failure,
    );
    assert.ok(!lines.join("\n").includes("private details"), failure);
  }
  const advice = run({
    advice: () => {
      throw new Error("advice failed");
    },
  });
  assert.deepEqual(advice.got, PASSED);
  assert.equal(advice.calls.length, 1);
  assert.equal(advice.lines.at(-1), "merged");
});

void test("an enqueue or a failed merge closes nothing", () => {
  assert.deepEqual(run({}, "", true).calls, []);
  const failed = run({
    forge: (operation: string) => {
      if (operation === "merge") throw new PyValueError("merge failed");
      return dict(RANGE);
    },
  });
  assert.deepEqual(failed.calls, []);
});
