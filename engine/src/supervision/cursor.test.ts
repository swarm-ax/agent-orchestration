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

void test("a cursor too large to read back keeps what it holds, stays stable and says it was truncated", () => {
  const { dir, done } = scratch();
  try {
    const long = "t".repeat(200);
    const rows = Array.from({ length: 90_000 }, (_, index) => ({
      plan: `plan-${index % 100}`,
      item: `item-${index}`,
      thread: `${long}-${index}`,
      classification: "stalled",
    }));
    const next = advanceCursor(readCursor(dir).cursor, rows, T1);
    writeCursor(dir, next.cursor);
    const reread = readCursor(dir);
    assert.equal(reread.note, undefined, "a written cursor is always readable");
    assert.equal(reread.cursor.truncated, true);
    assert.ok(reread.cursor.keys.size < rows.length);
    assert.ok((next.note ?? "").includes("stay unnumbered"), next.note);
    const numbers = [...reread.cursor.keys.values()].map((entry) => entry.n).sort((a, b) => a - b);
    assert.deepEqual(
      [numbers[0], numbers.at(-1)],
      [1, reread.cursor.keys.size],
      "no number is spent on a left-out exception",
    );
    const again = advanceCursor(reread.cursor, rows, T2);
    assert.equal(
      again.changed,
      false,
      "a full cursor stays stable: nothing is evicted and renumbered",
    );
  } finally {
    done();
  }
});

void test("a transition number about to pass MAX_SAFE_INTEGER restarts in a new epoch with a note", () => {
  const { dir, done } = scratch();
  try {
    const epoch = "0123456789abcdef";
    const near = Number.MAX_SAFE_INTEGER - 1;
    const stored = {
      v: 1,
      epoch,
      cursor: near,
      keys: { '["a","I1","I1-thread"]': ["failed", near, T1] },
    };
    writeFileSync(join(dir, ".supervision.cursor.json"), JSON.stringify(stored));
    const read = readCursor(dir);
    assert.equal(read.note, undefined);
    const rows = [row("a", "I1", "quota"), row("b", "I2", "stalled"), row("c", "I3", "failed")];
    const next = advanceCursor(read.cursor, rows, T2);
    assert.notEqual(next.cursor.epoch, epoch);
    assert.ok(Number.isSafeInteger(next.cursor.cursor));
    assert.deepEqual(
      [...next.cursor.keys.values()].map((entry) => entry.n),
      [1, 2, 3],
    );
    assert.ok((next.note ?? "").includes("new epoch"), next.note);
  } finally {
    done();
  }
});

void test("a cursor whose keys are a JSON array is not a cursor", () => {
  const { dir, done } = scratch();
  try {
    const stored = { v: 1, epoch: "0123456789abcdef", cursor: 0, keys: [] };
    writeFileSync(join(dir, ".supervision.cursor.json"), JSON.stringify(stored));
    assert.ok((readCursor(dir).note ?? "").startsWith("reset the observer cursor"));
  } finally {
    done();
  }
});

void test("a reset cursor is written once even on a quiet tick, then stays quiet", () => {
  const { dir, done } = scratch();
  try {
    writeFileSync(join(dir, ".supervision.cursor.json"), "{nope");
    const first = readCursor(dir);
    assert.ok(first.note !== undefined);
    const quiet = advanceCursor(first.cursor, [], T1);
    assert.equal(quiet.changed, true, "the new epoch must be persisted");
    writeCursor(dir, quiet.cursor);
    const second = readCursor(dir);
    assert.equal(second.note, undefined);
    assert.equal(second.cursor.epoch, first.cursor.epoch);
    assert.equal(advanceCursor(second.cursor, [], T2).changed, false);
  } finally {
    done();
  }
});
