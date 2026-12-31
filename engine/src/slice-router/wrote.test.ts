import assert from "node:assert/strict";
import test from "node:test";

import {
  aheadOfBatch,
  beforeBatch,
  effectCount,
  markAtomicWrite,
  markWrite,
  resetWrite,
} from "./wrote.ts";

void test("a write counts as an effect unless its one system call failed", (t) => {
  t.after(resetWrite);
  const start = effectCount();
  assert.throws(() =>
    markAtomicWrite("page.json", () => {
      throw new Error("no rename");
    }),
  );
  assert.equal(effectCount(), start);
  markAtomicWrite("page.json", () => {});
  markWrite("ledger.jsonl");
  assert.equal(effectCount(), start + 2);
});

void test("the batch check ends with its work, also when that fails", () => {
  assert.equal(beforeBatch(aheadOfBatch), true);
  assert.equal(aheadOfBatch(), false);
  assert.throws(() =>
    beforeBatch(() => {
      throw new Error("no answer");
    }),
  );
  assert.equal(aheadOfBatch(), false);
});
