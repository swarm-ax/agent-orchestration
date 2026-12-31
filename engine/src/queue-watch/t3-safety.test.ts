import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { decideNotice } from "./notice-decision.ts";
import { readT3Safety } from "./t3-safety.ts";

// Absent adapter skips all I/O. Missing targets, questions, unsafe files and
// schema drift defer unchanged. Only explicit archive/deletion answers gone.
// Clear never proves delivery. No sends, store locks, body reads or file creation.
const p = "orchestration_v2_projection_";
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "queue-safety-"));
  const path = join(home, "state ?#.sqlite");
  const db = new DatabaseSync(path);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(home, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE ${p}metadata(projection_name TEXT, schema_version INTEGER);
    INSERT INTO ${p}metadata VALUES ('thread-projections',2),('other',3);
    CREATE TABLE ${p}threads(thread_id TEXT, archived_at TEXT, deleted_at TEXT);
    INSERT INTO ${p}threads VALUES ('target',NULL,NULL);
    CREATE TABLE ${p}runtime_requests(thread_id TEXT, kind TEXT, status TEXT, mode TEXT);
    INSERT INTO ${p}runtime_requests VALUES ('other','user_input','pending','live');
    PRAGMA schema_version=88;
  `);
  return { db, path, home, target: () => readT3Safety(path, "target")?.target };
}

void test("absence opts out, clear supplies only safety and the unknown listener margin", (t) => {
  assert.equal(readT3Safety(null, "target"), null);
  const { path } = fixture(t);
  const safety = readT3Safety(path, "target");
  assert.ok(safety);
  assert.deepEqual(safety, { target: "clear", listener: "unknown" });
  const fact = {
    host: "host",
    repo: "a/b",
    pr: 1,
    thread: "target",
    head: null,
    visit: "1",
    outcome: "unavailable",
  } as const;
  const at = (now: number) =>
    decideNotice({
      ...safety,
      fact,
      enabled: true,
      detectedAt: 0,
      now,
      proof: null,
      forge: "current",
    });
  assert.equal(at(44999).reason, "listener");
  assert.equal(at(45000).action, "send");
});

void test("F5 missing differs from gone and unreadable", (t) => {
  const { db, path, target } = fixture(t);
  assert.equal(readT3Safety(path, "missing")?.target, "target-missing");
  for (const column of ["archived_at", "deleted_at"]) {
    db.exec(`UPDATE ${p}threads SET ${column}='2026-01-01T00:00:00Z'`);
    assert.equal(target(), "gone");
    db.exec(`UPDATE ${p}threads SET ${column}=NULL`);
  }
  db.exec("BEGIN EXCLUSIVE");
  assert.equal(target(), "snapshot-unreadable");
  db.exec("ROLLBACK");
  assert.equal(target(), "clear");
});

void test("live WAL sees committed questions in either mode, never uncommitted answers", (t) => {
  const { db, target, home } = fixture(t);
  db.exec(`PRAGMA journal_mode=WAL;
    INSERT INTO ${p}runtime_requests VALUES ('target','command','pending','live')`);
  const before = readdirSync(home);
  assert.equal(target(), "clear");
  for (const mode of ["live", "message"]) {
    db.exec(`INSERT INTO ${p}runtime_requests VALUES ('target','user_input','pending','${mode}')`);
    assert.equal(target(), "question");
    db.exec(`BEGIN IMMEDIATE; UPDATE ${p}runtime_requests SET status='resolved'`);
    assert.equal(target(), "question");
    db.exec("COMMIT");
    assert.equal(target(), "clear");
  }
  assert.deepEqual(readdirSync(home), before);
});

void test("an unrelated reason column cannot mask a pending question", (t) => {
  const { db, target } = fixture(t);
  db.exec(`ALTER TABLE ${p}runtime_requests ADD COLUMN reason TEXT;
    INSERT INTO ${p}runtime_requests VALUES ('target','user_input','pending','live',NULL)`);
  assert.equal(target(), "question");
});

void test("F3 unknown request fields cannot rule out a question", (t) => {
  const { db, target } = fixture(t);
  const insert = db.prepare(`INSERT INTO ${p}runtime_requests VALUES ('target',?,?,'live')`);
  for (const [kind, status] of [
    ["user-input", "pending"],
    [null, "pending"],
    ["user_input", "open"],
    ["user_input", null],
    ["command", "waiting"],
  ] as const) {
    insert.run(kind, status);
    assert.equal(target(), "schema");
    db.exec(`DELETE FROM ${p}runtime_requests WHERE thread_id='target'`);
  }
});

void test("F3 only a unique thread projection version 2 counts, regardless of cookie", (t) => {
  const { db, target } = fixture(t);
  assert.equal(target(), "clear");
  db.exec(`PRAGMA schema_version=2; UPDATE ${p}metadata SET schema_version=3`);
  assert.equal(target(), "schema");
  db.exec(`DELETE FROM ${p}metadata`);
  assert.equal(target(), "schema");
  db.exec(`INSERT INTO ${p}metadata VALUES ('thread-projections',2),('thread-projections',2)`);
  assert.equal(target(), "schema");
});

void test("reject every replacement view and missing or generated safety column", (t) => {
  const { db, target } = fixture(t);
  for (const table of ["threads", "metadata", "runtime_requests"]) {
    db.exec(`BEGIN; ALTER TABLE ${p}${table} RENAME TO unrelated;
      CREATE VIEW ${p}${table} AS SELECT * FROM unrelated; COMMIT`);
    assert.equal(target(), "schema");
    db.exec(`DROP VIEW ${p}${table}; ALTER TABLE unrelated RENAME TO ${p}${table}`);
  }
  db.exec(`ALTER TABLE ${p}runtime_requests DROP COLUMN status`);
  assert.equal(target(), "schema");
  db.exec(`ALTER TABLE ${p}runtime_requests ADD COLUMN status AS (mode)`);
  assert.equal(target(), "schema");
});

void test("F4 stopped WAL with missing or unsafe sidecars creates nothing", (t) => {
  const { db, path, home, target } = fixture(t);
  db.exec("PRAGMA journal_mode=WAL");
  db.close();
  const unchanged = () => {
    const before = readdirSync(home);
    assert.equal(target(), "snapshot-unreadable");
    assert.deepEqual(readdirSync(home), before);
  };
  unchanged();
  writeFileSync(path + "-wal", "");
  unchanged();
  symlinkSync(path, path + "-shm");
  unchanged();
});

void test("missing, corrupt, directory and symlink snapshots fail closed", (t) => {
  const { db, path, home, target } = fixture(t);
  db.close();
  rmSync(path);
  assert.equal(target(), "snapshot-unreadable");
  assert.deepEqual(readdirSync(home), []);
  assert.equal(readT3Safety(home, "target")?.target, "snapshot-unreadable");
  writeFileSync(path, "corrupt");
  assert.equal(target(), "snapshot-unreadable");
  symlinkSync(path, path + ".link");
  assert.equal(readT3Safety(path + ".link", "target")?.target, "snapshot-unreadable");
});
