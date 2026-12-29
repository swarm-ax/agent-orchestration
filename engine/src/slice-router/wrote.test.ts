import assert from "node:assert/strict";
import test from "node:test";

import {
  aheadOfBatch,
  beforeBatch,
  effectCount,
  markAtomicWrite,
  markWrite,
  newRowId,
  resetWrite,
  runInBatch,
  savesNoCache,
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

void test("a row id counts as an effect, since it cannot be given back", () => {
  const start = effectCount();
  const ids = [newRowId(), newRowId()];
  assert.equal(effectCount(), start + 2);
  assert.equal(new Set(ids).size, 2);
  assert.deepEqual(
    ids.map((id) => [id.length, id.includes("-")]),
    [
      [32, false],
      [32, false],
    ],
  );
});

void test("the batch check and the cache bar end with their work, also when that fails", () => {
  for (const [during, seen] of [
    [beforeBatch, aheadOfBatch],
    [runInBatch, savesNoCache],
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
