// #617 twin replay T2: the replay's own decisions. A call gets one verdict from the engine's output
// and copy, and on a chain from Python's on the engine's copy, `--now` is pinned to one instant
// where the form takes it, and the engine's output is read only in the shape `engine-call.ts`
// prints.
import assert from "node:assert/strict";
import test from "node:test";

import { acceptsNow, engineOutput, pinNow, verdictOf } from "./replay.ts";

const ANSWER = { deferred: false, exit: 0, stdout: "a\n", stderr: "" };
const DEFER = { deferred: true, exit: null, stdout: "", stderr: "" };
const DIFF = [{ where: "stdout", line: 1 }] as const;

void test("a call is answered equal, deferred with or without writing, or diverged", () => {
  const never = () => assert.fail("a deferred call is not compared");
  assert.deepEqual(
    verdictOf(ANSWER, true, () => []),
    { verdict: "answered equal", differences: [] },
  );
  assert.deepEqual(
    verdictOf(ANSWER, false, () => DIFF),
    { verdict: "diverged", differences: DIFF },
  );
  assert.deepEqual(verdictOf(DEFER, true, never), {
    verdict: "deferred without writing",
    differences: [],
  });
  assert.deepEqual(verdictOf(DEFER, false, never), {
    verdict: "deferred but wrote",
    differences: [],
  });
  assert.deepEqual(verdictOf(undefined, true, never), {
    verdict: "diverged",
    differences: [{ where: "exit" }],
  });
});

void test("on a chain, Python's answer on the engine's copy is judged by why it ran", () => {
  const never = () => assert.fail("a call the engine wrote before handing over is not compared");
  assert.deepEqual(verdictOf(ANSWER, false, never, "deferred"), {
    verdict: "deferred but wrote",
    differences: [],
  });
  for (const [unchanged, handed, verdict] of [
    [true, "deferred", "deferred without writing"],
    [false, "turn", "equal on Python's turn"],
    [true, "turn", "equal on Python's turn"],
  ] as const) {
    assert.deepEqual(
      verdictOf(ANSWER, unchanged, () => [], handed),
      { verdict, differences: [] },
    );
    assert.deepEqual(
      verdictOf(ANSWER, unchanged, () => DIFF, handed),
      {
        verdict: "diverged",
        differences: DIFF,
      },
    );
    assert.deepEqual(verdictOf(undefined, unchanged, never, handed), {
      verdict: "diverged",
      differences: [{ where: "exit" }],
    });
  }
});

void test("the engine's output is read only in engine-call's shape", () => {
  assert.deepEqual(engineOutput(JSON.stringify(ANSWER)), ANSWER);
  assert.deepEqual(engineOutput(JSON.stringify(DEFER)), DEFER);
  for (const bad of [
    "",
    "not json",
    "[]",
    "null",
    JSON.stringify({ ...ANSWER, deferred: "no" }),
    JSON.stringify({ ...ANSWER, deferred: 0 }),
    JSON.stringify({ ...ANSWER, exit: "0" }),
    JSON.stringify({ ...ANSWER, stdout: 1 }),
    JSON.stringify({ ...ANSWER, stderr: null }),
    JSON.stringify({ ...ANSWER, exit: null }),
    JSON.stringify({ ...DEFER, exit: 0 }),
  ])
    assert.equal(engineOutput(bad), undefined, bad);
});

void test("a form takes --now only when argparse asks for its value", () => {
  assert.equal(acceptsNow("orch.py tick: error: argument --now: expected one argument\n"), true);
  assert.equal(acceptsNow("orch.py classify: error: unrecognized arguments: --now\n"), false);
  assert.equal(acceptsNow("see python3 orch.py classify --help for supported flags\n"), false);
  assert.equal(acceptsNow("error: argument --nowhere: expected one argument\n"), false);
});

void test("--now is pinned to the replay's instant unless the call already gives one", () => {
  const now = "2026-12-24T12:00:00+00:00";
  assert.deepEqual(pinNow(["tick", "--plans-dir", "p"], true, now), [
    "tick",
    "--plans-dir",
    "p",
    "--now",
    now,
  ]);
  assert.deepEqual(pinNow(["tick", "--now", "x"], true, now), ["tick", "--now", "x"]);
  assert.deepEqual(pinNow(["tick", "--now=x"], true, now), ["tick", "--now=x"]);
  assert.deepEqual(pinNow(["classify"], false, now), ["classify"]);
});
