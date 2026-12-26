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

function run(operation = "merge", enqueue = false, failure = "") {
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
  const got = finishLanding({ ...ports, closing }, a, pre, input);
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
  ]);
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
  assert.deepEqual(run("queue").calls, ["read", "queue"]);
  assert.deepEqual(run("merge", true).calls, ["read"]);
});
