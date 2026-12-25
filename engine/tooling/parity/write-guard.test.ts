import assert from "node:assert/strict";
import test from "node:test";

import { refusal } from "../../src/slice-router/host-shape/tree.ts";
import { markWrite, writeGuard } from "../../src/slice-router/wrote.ts";
import { verdictOf } from "./twin/replay.ts";
import { guardDefer, isWriteGuardOutput } from "./write-guard.ts";

void test("guardDefer fails on an injected write-then-defer and resets write state", () => {
  assert.throws(
    () =>
      guardDefer(["item", "plan.md", "a"], () => {
        markWrite("/tmp/plan.md");
        return { status: "defer", reason: "injected" };
      }),
    /error: engine failed after writing \/tmp\/plan\.md; skipped Python fallback/u,
  );
  assert.equal(writeGuard(["item"]), undefined);

  assert.throws(
    () =>
      guardDefer(["select", "--role", "reviewer"], () => {
        markWrite("/tmp/ledger.jsonl");
        return { kind: "defer", reason: "injected" };
      }),
    /error: engine failed after writing \/tmp\/ledger\.jsonl; skipped Python fallback/u,
  );
  assert.equal(writeGuard(["select"]), undefined);
});

void test("guardDefer allows a handled write and clears state before the next defer", () => {
  const handled = guardDefer(["log"], () => {
    markWrite("/tmp/ledger.jsonl");
    return { status: "handled", exitCode: 0, stdout: "", stderr: "" };
  });
  assert.equal(handled.status, "handled");
  assert.equal(writeGuard(["log"]), undefined);

  const deferred = guardDefer(["log"], () => ({ status: "defer", reason: "pre-write" }));
  assert.equal(deferred.status, "defer");
});

void test("refusal and twin replay reject write-guard stderr", () => {
  const stderr =
    "error: engine failed after writing /tmp/plan.md; skipped Python fallback\n" +
    "action: run cat /tmp/plan.md to check whether the write landed before repeating item\n";
  assert.equal(isWriteGuardOutput(stderr), true);
  assert.equal(refusal({ code: 1, stdout: "", stderr }), false);
  assert.deepEqual(
    verdictOf({ deferred: false, exit: 1, stdout: "", stderr }, true, () => []),
    { verdict: "deferred but wrote", differences: [] },
  );
});
