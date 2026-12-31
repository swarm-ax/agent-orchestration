import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { recordWaitExit } from "./hook-record.ts";
import { queryNotice } from "./notice-query.ts";
import { addWatch, endWatch, readRecord, recordPath, type Notice } from "./store.ts";

// Route                             Answer        Deferred unchanged / forbidden
// Disabled, batching                hold          pending, no reads
// Confirmed obsolete dequeue        suppress      no T3 or receipt read
// Archived/deleted                  drop          missing target never implies deletion
// Pending/unknown question          hold          never fail open on question safety
// Possible listener                 hold to 45s   no acknowledgement on activity alone
// Matching run + watch/receipt      suppress      never cross thread, head, outcome or visit
// Idle or expired margin            send          unknown forge holds, no actual send
// Cuts between any reads            retry         no store lock, writes or process launch
const epoch = Date.parse("2026-01-01T00:00:00Z");
const stamp = (ms: number) => new Date(epoch + ms).toISOString();
const notice: Notice = {
  id: "ab123456-1234-1234-1234-123456789abc",
  repo: "Org/Repo",
  pr: 8,
  head: "a".repeat(40),
  thread: "target",
  outcome: "dequeued",
  detectedAt: stamp(0),
  url: "",
  inspect: "inspect",
};
const p = "orchestration_v2_projection_";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "notice-"));
  const database = join(dir, "fake #1.sqlite");
  const db = new DatabaseSync(database);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`
 CREATE TABLE ${p}threads(thread_id PRIMARY KEY, archived_at, deleted_at, payload_json);
 CREATE TABLE ${p}runtime_requests(thread_id,kind,status,mode);
 CREATE TABLE ${p}provider_threads(thread_id,payload_json);
 CREATE TABLE ${p}turn_items(thread_id,type,status);
 CREATE TABLE ${p}runs(thread_id,requested_at);
 INSERT INTO ${p}threads VALUES ('target',NULL,NULL,'{}');
 INSERT INTO ${p}runtime_requests VALUES ('other','user_input','pending','live');
 INSERT INTO ${p}runs VALUES ('other','${stamp(5000)}');`);
  const input = { dir, database, notice, now: epoch + 10000, forge: "current" as const };
  const at = (ms: number) => queryNotice({ ...input, now: epoch + ms }).action;
  const run = (ms: number) => db.prepare(`INSERT INTO ${p}runs VALUES ('target',?)`).run(stamp(ms));
  const watch = (fields: object) =>
    db.prepare(`UPDATE ${p}threads SET payload_json=?`).run(
      JSON.stringify({
        pullRequests: [
          {
            repository: "org/repo",
            number: 8,
            watch: { headSha: notice.head, startedAt: stamp(-1000) },
            ...fields,
          },
        ],
      }),
    );
  return { dir, db, input, at, run, watch };
}

void test("no adapter, batching, forge uncertainty and replacement", (t) => {
  const { input, at, dir } = fixture(t);
  const absent = join(dir, "missing");
  assert.equal(queryNotice({ ...input, database: null }).action, "hold");
  assert.equal(at(9999), "hold");
  assert.equal(at(10000), "send");
  assert.equal(queryNotice({ ...input, forge: "unknown" }).action, "hold");
  for (const forge of ["requeued", "head-changed"] as const)
    assert.equal(queryNotice({ ...input, database: absent, forge }).action, "suppress");
  assert.equal(
    queryNotice({ ...input, notice: { ...notice, outcome: "head-changed" }, forge: "head-changed" })
      .action,
    "send",
  );
  assert.equal(queryNotice({ ...input, database: absent, now: epoch + 60000 }).action, "hold");
  assert.deepEqual(readdirSync(dir), ["fake #1.sqlite"]);
});

void test("fresh safety check on every call, including approvals and both user input modes", (t) => {
  const { db, at } = fixture(t);
  db.exec(`INSERT INTO ${p}runtime_requests VALUES ('target','command','pending','live')`);
  assert.equal(at(10000), "send");
  for (const mode of ["live", "message"]) {
    db.exec(`INSERT INTO ${p}runtime_requests VALUES ('target','user_input','pending','${mode}')`);
    assert.equal(at(90000), "hold");
    db.exec(`UPDATE ${p}runtime_requests SET status='resolved'`);
    assert.equal(at(90000), "send");
  }
  db.exec(`DROP TABLE ${p}runtime_requests`);
  assert.equal(at(90000), "hold");
});

void test("missing target, archived and deleted", (t) => {
  const { db, at } = fixture(t);
  db.exec(`UPDATE ${p}threads SET archived_at='date'`);
  assert.equal(at(10000), "drop");
  db.exec(`UPDATE ${p}threads SET archived_at=NULL,deleted_at='date'`);
  assert.equal(at(10000), "drop");
  db.exec(`DELETE FROM ${p}threads`);
  assert.equal(at(90000), "hold");
});

void test("activity without direct evidence only buys time", (t) => {
  const { db, at, run, input } = fixture(t);
  run(1);
  db.exec(`INSERT INTO ${p}turn_items VALUES ('target','command_execution','running')`);
  assert.equal(at(44999), "hold");
  assert.equal(at(45000), "send");
  db.exec(`UPDATE ${p}turn_items SET status='completed'`);
  assert.equal(at(10000), "send");
  db.exec(`INSERT INTO ${p}provider_threads VALUES ('target','{"pendingBackgroundTasks":[{}]}')`);
  assert.equal(at(44000), "hold");
  db.exec(`DROP TABLE ${p}turn_items`);
  assert.equal(at(44000), "hold");
  assert.deepEqual(queryNotice({ ...input, now: epoch + 45000 }), {
    action: "send",
    reason: "snapshot-unreadable",
  });
});

void test("only the matching watch with a subsequent run can suppress", (t) => {
  const { at, watch, run } = fixture(t);
  watch({});
  run(-1);
  assert.equal(at(44999), "hold");
  assert.equal(at(45000), "send");
  run(0);
  assert.equal(at(45000), "suppress");
  for (const fields of [
    { number: 9 },
    { repository: "org/other" },
    { source: "stack-dismissed" },
    { watch: { headSha: "b".repeat(40) } },
    { watch: { startedAt: stamp(1) } },
  ]) {
    watch(fields);
    assert.equal(at(45000), "send");
  }
});

void test("exit receipt cut, orphan, time bounds and every identity component", (t) => {
  const { at, run, dir, input } = fixture(t);
  const folder = join(dir, "wait-exited");
  mkdirSync(folder);
  const path = join(folder, notice.id + ".dequeued.json");
  const receipt = { ...notice, exitedAt: stamp(-15000) };
  assert.equal(at(10000), "send");
  writeFileSync(path, "{");
  assert.equal(at(45000), "send");
  writeFileSync(path, JSON.stringify(receipt));
  assert.equal(at(44999), "hold");
  run(-15001);
  assert.equal(at(45000), "send");
  run(-15000);
  assert.equal(at(45000), "suppress");
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(receipt));
  for (const fields of [
    { repo: "other/repo" },
    { id: "other" },
    { thread: "other" },
    { pr: 9 },
    { outcome: "closed" },
    { head: null },
    { exitedAt: stamp(-15001) },
    { exitedAt: "bad" },
    { exitedAt: stamp(45001) },
  ]) {
    writeFileSync(path, JSON.stringify({ ...receipt, ...fields }));
    assert.equal(at(45000), "send");
  }
  assert.equal(queryNotice({ ...input, notice: { ...notice, id: "../unsafe" } }).action, "send");
});

void test("a busy database or replaced request projection cannot clear the question guard", (t) => {
  const { db, at } = fixture(t);
  db.exec("BEGIN EXCLUSIVE");
  assert.equal(at(60000), "hold");
  db.exec("ROLLBACK");
  db.exec(`DROP TABLE ${p}runtime_requests;
 CREATE VIEW ${p}runtime_requests AS SELECT 'target' AS thread_id, 'command' AS kind, 'pending' AS status`);
  assert.equal(at(60000), "hold");
});

void test("real hook receipts before and after end never mutate or cover another visit", (t) => {
  const { dir, input, run } = fixture(t);
  run(100);
  const path = recordPath(dir, notice.repo, notice.pr);
  for (const before of [true, false]) {
    const watch = addWatch(
      dir,
      {
        repo: notice.repo,
        pr: notice.pr,
        thread: notice.thread,
        head: notice.head,
        inspect: "inspect",
        labels: ["queue"],
      },
      epoch - 5000,
    );
    if (before) recordWaitExit(dir, watch, "dequeued", epoch - 1);
    endWatch(dir, watch, notice, epoch);
    const bytes = readFileSync(path);
    const pending = readRecord(path)?.pending.at(-1);
    assert.ok(pending);
    const query = () => queryNotice({ ...input, notice: pending, now: epoch + 45000 }).action;
    assert.equal(query(), before ? "suppress" : "send");
    if (!before) recordWaitExit(dir, watch, "dequeued", epoch + 1);
    assert.equal(query(), "suppress");
    assert.deepEqual(readFileSync(path), bytes);
  }
});
