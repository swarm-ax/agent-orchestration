import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openProjectionWithMode } from "./sqlite.ts";

void test("sqlite version gating selects WAL >= 3.51.3 and DELETE+OFF < 3.51.3", (t) => {
  const root = mkdtempSync(join(tmpdir(), "projection-ver-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const old = openProjectionWithMode(join(root, "old.sqlite"), {
    sqliteVersion: 3046001,
    journalMode: "wal",
  });
  t.after(() => old.db.close());
  assert.equal(old.journalMode, "delete");
  assert.equal(old.sqliteVersion, 3046001);
  assert.equal(old.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  assert.equal(old.db.prepare("PRAGMA synchronous").get()?.synchronous, 0);
  assert.equal(old.db.prepare("PRAGMA busy_timeout").get()?.timeout, 0);

  const edgeOld = openProjectionWithMode(join(root, "edge-old.sqlite"), {
    sqliteVersion: 3051002,
  });
  t.after(() => edgeOld.db.close());
  assert.equal(edgeOld.journalMode, "delete");
  assert.equal(edgeOld.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  assert.equal(edgeOld.db.prepare("PRAGMA synchronous").get()?.synchronous, 0);
  assert.equal(edgeOld.db.prepare("PRAGMA busy_timeout").get()?.timeout, 0);

  const edgeNew = openProjectionWithMode(join(root, "edge-new.sqlite"), {
    sqliteVersion: 3051003,
  });
  t.after(() => edgeNew.db.close());
  assert.equal(edgeNew.journalMode, "wal");
  assert.equal(edgeNew.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(edgeNew.db.prepare("PRAGMA synchronous").get()?.synchronous, 0);
  assert.equal(edgeNew.db.prepare("PRAGMA busy_timeout").get()?.timeout, 0);

  const modern = openProjectionWithMode(join(root, "modern.sqlite"));
  t.after(() => modern.db.close());
  assert.ok(modern.sqliteVersion >= 3051003);
  assert.equal(modern.journalMode, "wal");
  assert.equal(modern.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  assert.equal(modern.db.prepare("PRAGMA synchronous").get()?.synchronous, 0);
  assert.equal(modern.db.prepare("PRAGMA busy_timeout").get()?.timeout, 0);
});

void test("DELETE+OFF fallback recovers hot journal and stale WAL sidecars cleanly", (t) => {
  const root = mkdtempSync(join(tmpdir(), "projection-hot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "proj.sqlite");

  const seed = openProjectionWithMode(path, { sqliteVersion: 3046001 });
  seed.db.exec("CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES(1);");
  seed.db.close();

  const killed = spawnSync(process.execPath, [
    "-e",
    `import { DatabaseSync } from "node:sqlite";
     const db = new DatabaseSync(${JSON.stringify(path)});
     db.exec("PRAGMA synchronous=OFF; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE; INSERT INTO items VALUES(2);");
     process.kill(process.pid, "SIGKILL");`,
  ]);
  assert.equal(killed.signal, "SIGKILL");
  assert.ok(existsSync(path + "-journal"));

  writeFileSync(path + "-wal", "stale-wal");
  writeFileSync(path + "-shm", "stale-shm");

  const recovered = openProjectionWithMode(path, { sqliteVersion: 3046001 });
  t.after(() => recovered.db.close());
  assert.equal(recovered.journalMode, "delete");
  assert.deepEqual(
    recovered.db
      .prepare("SELECT id FROM items ORDER BY id")
      .all()
      .map((r) => r.id),
    [1],
  );
  assert.equal(recovered.db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.ok(!readdirSync(root).includes("proj.sqlite-journal"));
});
