import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { comparableFile } from "./tree.ts";

function entry(createdAtMs: number, path: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lineage-dump-test-"));
  try {
    const file = join(dir, "lineage.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE blobs (path TEXT, created_at_ms INTEGER)");
    db.prepare("INSERT INTO blobs VALUES (?, ?)").run(path, createdAtMs);
    db.close();
    return `file 600 ${readFileSync(file, "latin1")}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("lineage.db compares by rows, masking only clocks of the run", () => {
  const ran = { start: 1_000_000, end: 2_000_000, input: "" };
  const dump = (at: number, path = "a") => comparableFile("h/lineage.db", entry(at, path), ran);
  assert.equal(dump(1_100_000), dump(1_900_000));
  assert.notEqual(dump(1_100_000), dump(1_100_000, "b"));
  assert.notEqual(dump(10), dump(11));
});
