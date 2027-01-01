import assert from "node:assert/strict";
import test from "node:test";

import {
  aheadOfBatch,
  beforeBatch,
  effectCount,
  markAtomicWrite,
  markWrite,
  resetWrite,
  savesNoCache,
  withoutCache,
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

void test("the batch check and the cache bar end with their work, also when that fails", () => {
  for (const [during, seen] of [
    [beforeBatch, aheadOfBatch],
    [withoutCache, savesNoCache],
  ] as const) {
    assert.equal(during(seen), true);
    assert.equal(seen(), false);
    assert.throws(() =>
      during(() => {
        throw new Error("no answer");
      }),
    );
    assert.equal(seen(), false);
  }
});
