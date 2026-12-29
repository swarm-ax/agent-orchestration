import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { comparableFile } from "./tree.ts";

function entry(...rows: [string, number | string][]): string {
  const dir = mkdtempSync(join(tmpdir(), "lineage-dump-test-"));
  try {
    const file = join(dir, "lineage.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE blobs (path TEXT, created_at_ms INTEGER)");
    const insert = db.prepare("INSERT INTO blobs VALUES (?, ?)");
    for (const row of rows) insert.run(...row);
    db.close();
    return `file 600 ${readFileSync(file, "latin1")}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("lineage.db compares by rows, masking only clocks of the run", () => {
  const ran = { start: 1_000_000, end: 2_000_000, input: "" };
  const dump = (at: number, path = "a") => comparableFile("h/lineage.db", entry([path, at]), ran);
  assert.equal(dump(1_100_000), dump(1_900_000));
  assert.notEqual(dump(1_100_000), dump(1_100_000, "b"));
  assert.notEqual(dump(10), dump(11));
});

const window = { start: 1000, exactStart: 1800, end: 2100, input: "" };
const compared = (...rows: [string, number | string][]) =>
  comparableFile("h/lineage.db", entry(...rows), window);

void test("lineage.db keeps a stored text or fraction apart from a masked clock", () => {
  assert.notEqual(compared(["a", 1900]), compared(["a", "<ms>"]));
  assert.notEqual(compared(["a", 1900]), compared(["a", 1900.25]));
});

void test("lineage.db keeps a clock older than the run's exact start", () => {
  assert.notEqual(compared(["a", 1100]), compared(["a", 1900]));
});

void test("lineage.db ignores the physical order of rows, not their count", () => {
  assert.equal(compared(["a", 1], ["b", 2]), compared(["b", 2], ["a", 1]));
  assert.notEqual(compared(["a", 1], ["a", 1]), compared(["a", 1]));
});
