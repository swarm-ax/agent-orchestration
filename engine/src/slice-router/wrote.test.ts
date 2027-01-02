import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { nodeStateFiles } from "../commands/landing/forge/state-files.ts";
import {
  aheadOfBatch,
  beforeBatch,
  beforeEffects,
  checkStored,
  effectCount,
  foreseeing,
  judging,
  markAtomicWrite,
  markLock,
  markWrite,
  newRowId,
  recordedOutputs,
  refreshCache,
  rehearse,
  resetWrite,
  runInBatch,
  savesNoCache,
  withBeforeWrite,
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

void test("the check of a stored result writes nothing but the caches it refreshes", (t) => {
  t.after(resetWrite);
  const refused = { message: "a stored result is checked without writing" };
  const start = effectCount();
  const seen = checkStored(() => {
    refreshCache(() => markWrite("cache"));
    assert.throws(() => markWrite("ledger"), refused);
    // A handler that catches the refusal still cannot write.
    assert.throws(() => markWrite("ledger"), refused);
    return "stands";
  });
  assert.equal(seen, "stands");
  assert.throws(() =>
    checkStored(() => {
      refreshCache(() => assert.fail("no cache"));
    }),
  );
  markWrite("ledger");
  assert.equal(effectCount(), start + 2);
  // Outside that check, a first write still asks for its reservation.
  const first: string[] = [];
  withBeforeWrite(
    () => void first.push("reserved"),
    () => refreshCache(() => markWrite("cache")),
  );
  assert.deepEqual(first, ["reserved"]);
});

void test("a landing rehearsed past its forge finds its answer and leaves no state file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wrote-"));
  t.after(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, "old"), "");
  const files = nodeStateFiles(root);
  const staged: string[] = [];
  const landing = () => {
    files.makedirs(join(root, "a/b"));
    files.atomicText("new", "{}");
    files.unlink("old");
    // What a landing does before its file is in place is rehearsed too.
    files.stageText("new", "{}", () => void staged.push("new"));
    return foreseeing();
  };
  assert.equal(rehearse(landing, true), true);
  assert.deepEqual(staged, ["new"]);
  assert.equal(foreseeing(), false);
  // Without a forge to go past, the rehearsal ends at the first state file.
  const clearing = () => {
    files.unlink("old");
    return true;
  };
  assert.equal(rehearse(clearing), undefined);
  assert.deepEqual(readdirSync(root), ["old"]);
});

void test("a receipt names a state file once it is in place, and not one that failed", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wrote-"));
  t.after(() => {
    rmSync(root, { recursive: true });
    resetWrite();
  });
  resetWrite();
  const files = nodeStateFiles(root);
  mkdirSync(join(root, "folder"));
  files.atomicText("./folder/../b.json", "{}");
  files.atomicText("a.json", "{}", true);
  assert.throws(() => files.atomicText("folder", "{}"));
  files.atomicText("gone", "{}");
  files.unlink("gone");
  assert.deepEqual(recordedOutputs(), [
    { path: join(root, "a.json"), transient: false },
    { path: join(root, "b.json"), transient: true },
    { path: join(root, "gone"), transient: true },
  ]);
  resetWrite();
  assert.deepEqual(recordedOutputs(), []);
});

void test("a judged step that rehearses its handler is still judged after that", () => {
  const inner = () => rehearse(() => markWrite("row"));
  assert.equal(
    beforeEffects(() => [inner(), judging(), markLock()]),
    undefined,
  );
  assert.deepEqual(
    beforeEffects(() => [judging(), rehearse(judging)]),
    [true, false],
  );
  assert.equal(judging(), false);
  // What the rehearsal met is not taken for the end of the step, which fails by itself.
  assert.throws(
    () =>
      beforeEffects(() => {
        inner();
        throw new Error("handler");
      }),
    { message: "handler" },
  );
});
