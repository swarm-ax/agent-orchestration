import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test } from "node:test";

import { sqliteReceipts } from "./idempotency-sqlite.ts";
import { markWrite } from "./slice-router/wrote.ts";

const home = fs.mkdtempSync(join(tmpdir(), "receipts-"));
const root = join(home, ".idempotency");
const journal = root + "-journal";
const result = { status: 0, stdout: "done", stderr: "" };
let effects = 0;
function run(key = "first") {
  return sqliteReceipts(root, key, 1, { fingerprint: "same", ledger: join(home, "ledger") }, () => {
    effects++;
    return { result, streams: [], files: [] };
  });
}
beforeEach(() => {
  effects = 0;
  for (const name of fs.readdirSync(home)) fs.rmSync(join(home, name), { recursive: true });
});
after(() => fs.rmSync(home, { recursive: true }));
function snapshot(path: string) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  return {
    ino: stat.ino,
    mode: stat.mode,
    data: stat.isSymbolicLink() ? fs.readlinkSync(path) : fs.readFileSync(path),
  };
}
const privateFile = (path: string) => fs.writeFileSync(path, "unrelated", { mode: 0o600 });
function preserved() {
  const paths = [root, journal, root + "-wal", root + "-shm", join(home, "other")];
  const before = paths.map(snapshot);
  const count = effects;
  const answer = run("another");
  assert.ok(answer && "message" in answer && answer.message.startsWith("inspect " + root));
  assert.equal(effects, count);
  assert.deepEqual(paths.map(snapshot), before);
}
void test("fresh staging ignores unrelated files and publishes AO v1", () => {
  const staging = root + ".sqlite.staging";
  const paths = ["", "-wal", "-shm", "-journal"].map((s) => staging + s);
  paths.forEach(privateFile);
  const before = paths.map(snapshot);
  assert.deepEqual(run(), { result });
  assert.deepEqual(paths.map(snapshot), before);
  const header = fs.readFileSync(root);
  assert.equal(header.readUInt32BE(68), 0x414f4944);
  assert.equal(header.readUInt32BE(60), 1);
  assert.equal(fs.statSync(root).nlink, 1);
});
for (const suffix of ["-wal", "-shm", "-journal"])
  void test("never adopts orphan " + suffix, () => {
    privateFile(root + suffix);
    preserved();
  });
for (const suffix of ["-wal", "-shm"])
  void test("even a marked database refuses " + suffix, () => {
    assert.deepEqual(run(), { result });
    privateFile(root + suffix);
    preserved();
  });
for (const path of [root, journal])
  for (const kind of ["hard link", "symlink", "public"])
    void test(kind + " on " + (path === root ? "database" : "journal") + " blocks recovery", () => {
      assert.deepEqual(run(), { result });
      if (path === journal) privateFile(path);
      const other = join(home, "other");
      if (kind === "hard link") fs.linkSync(path, other);
      else if (kind === "public") fs.chmodSync(path, 0o644);
      else {
        fs.renameSync(path, other);
        fs.symlinkSync(other, path);
      }
      preserved();
    });
for (const change of [
  "PRAGMA application_id=0",
  "PRAGMA application_id=42",
  "PRAGMA user_version=2",
  "CREATE TABLE unrelated(x)",
])
  void test("refuses changed ownership or schema: " + change, () => {
    assert.deepEqual(run(), { result });
    const db = new DatabaseSync(root);
    try {
      db.exec(change);
    } finally {
      db.close();
    }
    if (change.startsWith("PRAGMA")) privateFile(journal);
    preserved();
  });

// Force SQLite to spill uncommitted pages, then keep its hot journal and the interrupted image.
for (const owned of [true, false])
  void test(
    owned
      ? "rollback precedes schema reads during growth"
      : "an unmarked v1 hot journal stays intact",
    () => {
      assert.deepEqual(run(), { result });
      const db = new DatabaseSync(root);
      let image: Buffer;
      let rollback: Buffer;
      let original;
      try {
        if (!owned) db.exec("PRAGMA application_id=0");
        original = db.prepare("SELECT * FROM receipts").all();
        db.exec(`PRAGMA cache_size=2; BEGIN IMMEDIATE;
      UPDATE receipts SET body='interrupted';
      INSERT INTO receipts VALUES ('bulk',hex(zeroblob(100000)),0,1)`);
        image = fs.readFileSync(root);
        rollback = fs.readFileSync(journal);
      } finally {
        db.close();
      }
      assert.equal(rollback.subarray(0, 8).toString("hex"), "d9d505f920a163d7");
      // Simulate a page-one write reaching disk ahead of the tail.
      image.writeUInt32BE(image.length, 28);
      fs.writeFileSync(root, image);
      fs.writeFileSync(journal, rollback, { mode: 0o600 });
      if (!owned) return preserved();
      assert.deepEqual(run(), { result });
      assert.equal(effects, 1);
      assert.equal(fs.existsSync(journal), false);
      const recovered = new DatabaseSync(root);
      try {
        assert.deepEqual(recovered.prepare("SELECT * FROM receipts").all(), original);
        assert.equal(recovered.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
      } finally {
        recovered.close();
      }
    },
  );

for (const boundary of ["file", "staging", "parent"])
  void test("a failed " + boundary + " sync prevents the effect", (t) => {
    const sync = fs.fsyncSync;
    const parent = fs.statSync(home).ino;
    const seen: string[] = [];
    const fault = t.mock.method(fs, "fsyncSync", (fd: number) => {
      const info = fs.fstatSync(fd);
      const step = info.isFile() ? "file" : info.ino === parent ? "parent" : "staging";
      seen.push(step);
      if (step === boundary) throw new Error("sync failed");
      sync(fd);
    });
    const answer = run();
    assert.ok(answer && "message" in answer);
    assert.equal(effects, 0);
    assert.equal(fs.existsSync(root), boundary === "parent");
    assert.equal(seen.at(-1), boundary);
    fault.mock.restore();
    assert.deepEqual(run(), { result });
    assert.equal(effects, 1);
  });

void test("a private unrelated journal beside a marked store stays intact", () => {
  assert.deepEqual(run(), { result });
  privateFile(journal);
  preserved();
});

void test("a long admission wait leaves the result its own reader wait", (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => {
    const now = clock;
    clock = 19200;
    return now;
  });
  const waits: unknown[] = [];
  const prepare = Reflect.get<DatabaseSync, "prepare">(DatabaseSync.prototype, "prepare");
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.startsWith("INSERT OR REPLACE INTO receipts"))
      waits.push(prepare.call(this, "PRAGMA busy_timeout").get()?.timeout);
    return prepare.call(this, sql);
  });
  const call = () =>
    sqliteReceipts(root, "k", 1, { fingerprint: "same", ledger: join(home, "ledger") }, () => {
      markWrite();
      effects++;
      return { result, streams: [], files: [] };
    });
  assert.deepEqual(call(), { result });
  assert.deepEqual(call(), { result });
  assert.equal(effects, 1);
  assert.deepEqual(waits, [800, 5000]);
});
