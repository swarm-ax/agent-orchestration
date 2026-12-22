// The supervisor's observer cursor: one transition number per (plan, item, thread) exception,
// assigned only when its classification changes, kept in `.supervision.cursor.json`.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { advanceCursor, readCursor, writeCursor, type CursorRow } from "./cursor.ts";

const has = (text: string) => (error: unknown) =>
  error instanceof Error && error.message.includes(text);
const T1 = "2026-12-21T10:00:00Z";
const T2 = "2026-12-21T10:05:00Z";

const row = (plan: string, item: string | null, classification: string): CursorRow => ({
  plan,
  item,
  thread: item === null ? null : `${item}-thread`,
  classification,
});

function scratch(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "orch-supervision-cursor-"));
  return { dir, done: () => rmSync(dir, { recursive: true }) };
}

void test("transitions are numbered in key order and only when a classification changes", () => {
  const { dir, done } = scratch();
  try {
    const empty = readCursor(dir);
    assert.equal(empty.note, undefined, "a missing cursor is not a problem");
    const rows = [row("b", "I2", "stalled"), row("a", "I1", "failed"), row("a", null, "unparsed")];
    const first = advanceCursor(empty.cursor, rows, T1);
    assert.equal(first.changed, true);
    assert.equal(first.cursor.cursor, 3);
    assert.deepEqual(
      [...first.cursor.keys].map(([key, entry]) => [key, entry.classification, entry.n]),
      [
        ['["a","I1","I1-thread"]', "failed", 1],
        ['["a",null,null]', "unparsed", 2],
        ['["b","I2","I2-thread"]', "stalled", 3],
      ],
    );
    writeCursor(dir, first.cursor);
    const reread = readCursor(dir);
    assert.deepEqual(reread.cursor, first.cursor);
    const quiet = advanceCursor(reread.cursor, [...rows].reverse(), T2);
    assert.equal(quiet.changed, false, "a repeated tick is no transition");
    assert.deepEqual(quiet.cursor, first.cursor);
    const moved = advanceCursor(
      quiet.cursor,
      [row("a", "I1", "failed"), row("b", "I2", "quota")],
      T2,
    );
    assert.equal(moved.changed, true);
    assert.equal(moved.cursor.cursor, 4);
    assert.deepEqual(moved.cursor.keys.get('["b","I2","I2-thread"]'), {
      classification: "quota",
      n: 4,
      since: T2,
    });
    assert.equal(moved.cursor.keys.has('["a",null,null]'), false, "resolved exceptions drop out");
    assert.equal(moved.cursor.keys.get('["a","I1","I1-thread"]')?.since, T1);
    const back = advanceCursor(moved.cursor, [row("a", null, "unparsed")], T2);
    assert.equal(back.cursor.keys.get('["a",null,null]')?.n, 5, "a returning exception is new");
    assert.equal(back.cursor.keys.size, 1, "the cursor holds only current exceptions");
  } finally {
    done();
  }
});

void test("plan and item names that are prototype keys are plain keys", () => {
  const rows = [row("__proto__", "constructor", "failed"), row("toString", null, "unparsed")];
  const next = advanceCursor(readCursor("/nonexistent").cursor, rows, T1);
  assert.equal(next.cursor.keys.size, 2);
  assert.equal(({} as Record<string, unknown>).failed, undefined);
});

void test("a corrupt, foreign, oversized or linked cursor restarts in a new epoch with a note", () => {
  const { dir, done } = scratch();
  try {
    const path = join(dir, ".supervision.cursor.json");
    const first = advanceCursor(readCursor(dir).cursor, [row("a", "I1", "failed")], T1);
    writeCursor(dir, first.cursor);
    const epoch = readCursor(dir).cursor.epoch;
    assert.equal(epoch.length, 16);
    assert.equal(Buffer.from(epoch, "hex").toString("hex"), epoch);
    for (const text of ["{nope", '{"v": 2}', '{"v": 1, "cursor": -1}', "x".repeat(17 << 20)]) {
      writeFileSync(path, text);
      const read = readCursor(dir);
      assert.ok((read.note ?? "").startsWith(`reset the observer cursor ${path}: `), read.note);
      assert.equal(read.cursor.cursor, 0);
      assert.notEqual(read.cursor.epoch, epoch, "a digest reader sees the restart");
    }
    rmSync(path);
    const target = join(dir, "target.json");
    writeFileSync(target, JSON.stringify({ v: 1, epoch, cursor: 9, keys: {} }));
    symlinkSync(target, path);
    assert.ok(
      (readCursor(dir).note ?? "").includes("not a regular file"),
      readCursor(dir).note ?? "",
    );
    assert.throws(() => writeCursor(dir, first.cursor), has("not a regular file"));
    const kept = JSON.parse(readFileSync(target, "utf8")) as { cursor: number };
    assert.equal(kept.cursor, 9, "never written through");
  } finally {
    done();
  }
});
