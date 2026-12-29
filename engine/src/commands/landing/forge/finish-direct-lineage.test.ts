import assert from "node:assert/strict";
import { test } from "node:test";

import { finishLanding, PyValueError, type ClosingPorts } from "./entry.ts";
import {
  COORDINATES,
  decision,
  dict,
  EVIDENCE,
  H,
  INPUTS,
  passed,
  R,
  RANGE,
  REF,
  SAVED,
  setup,
} from "./finish-fakes.test.ts";
import { INSPECT } from "./worktree-advice.ts";

function run(operation = "merge", enqueue = false, failure = "", advice?: () => string) {
  const calls: string[] = [];
  const { ports, lines } = setup({
    forge: (op: string) => {
      calls.push(op);
      if (op === "merge" && failure === "forge") throw new PyValueError("merge failed");
      return dict(RANGE);
    },
  });
  const closing: ClosingPorts = {
    reviewRows: () => {
      calls.push("rows");
      return [{ event: "review-round", ref: REF, repo: "demo", head: H }];
    },
    recorder: {
      record: (c) => {
        calls.push(c.prRef, c.head, c.base, ...c.linkedIssues);
        if (failure === "record") throw new Error("private details");
        return undefined;
      },
    },
  };
  const inputs = enqueue ? { ...INPUTS, enqueue } : INPUTS;
  const saved = decision(enqueue ? { queue: true } : {}, inputs);
  const item = { repo: "github.com/o/r", itemId: "12" };
  const a = { ...SAVED, operation };
  const pre = { item, current: dict(RANGE), coordinates: COORDINATES, saved };
  const admission = { ledgerRealpath: "/real/led/ledger.jsonl", raw: a };
  const input = {
    repo: item.repo,
    inputs,
    evidence: EVIDENCE,
    action: "land now",
    attestation: null,
    admission,
  };
  const { queue } = ports;
  const locks: typeof queue.locks = {
    ...queue.locks,
    lock: (path, work) => {
      const result = queue.locks.lock(path, work);
      calls.push("unlocked");
      return result;
    },
  };
  const landingAdvice: typeof ports.landingAdvice = (...args) => {
    if (advice === undefined) return ports.landingAdvice(...args);
    calls.push("advice");
    return advice();
  };
  const faked = { ...ports, queue: { ...queue, locks }, closing, landingAdvice };
  const got = finishLanding(faked, a, pre, input);
  return { calls, lines, got };
}
void test("direct merge closes the reviewed receipt only after the forge succeeds", () => {
  const { calls, got } = run();
  assert.deepEqual(got, passed(`merged; advice for ${H}`));
  assert.deepEqual(calls, [
    "read",
    "merge",
    "rows",
    REF,
    H,
    R,
    "github.com/o/r#1",
    "github.com/o/r#2",
    "unlocked",
  ]);
});
void test("CRA 1: the advice runs after the closing and the unlock, and its failure keeps the merge", () => {
  const { calls, got } = run("merge", false, "", () => assert.fail("advice failed"));
  assert.deepEqual(got, passed(`merged${INSPECT}`));
  assert.deepEqual(calls.slice(-3), ["github.com/o/r#2", "unlocked", "advice"]);
});
void test("failed forge merge skips closing", () => {
  assert.deepEqual(run("merge", false, "forge").calls, ["read", "merge"]);
});
void test("recorder exceptions preserve the merge and print one safe note", () => {
  const { got, lines } = run("merge", false, "record");
  assert.deepEqual(got, passed(`merged; advice for ${H}`));
  assert.equal(lines.length, 1);
  assert.ok((lines[0] ?? "").startsWith("note:"));
  assert.ok(!lines.join("").includes("private details"));
});
void test("neither queue path closes a PR on enqueue", () => {
  assert.deepEqual(run("queue").calls, ["read", "queue", "unlocked"]);
  assert.deepEqual(run("merge", true).calls, ["read", "unlocked"]);
});
