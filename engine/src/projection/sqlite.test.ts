import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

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

const OPEN_WORKER = `
import { parentPort, workerData } from "node:worker_threads";
import { openProjectionWithMode, sqliteCode } from "./src/projection/sqlite.ts";
const { path, journalMode, barrier } = workerData;
const view = new Int32Array(barrier);
Atomics.add(view, 0, 1);
Atomics.notify(view, 0);
while (Atomics.load(view, 1) === 0) Atomics.wait(view, 1, 0, 50);
try {
  const conn = openProjectionWithMode(path, { journalMode, openBusyTimeout: 1000 });
  const mode = conn.db.prepare("PRAGMA journal_mode").get()?.journal_mode;
  const sync = conn.db.prepare("PRAGMA synchronous").get()?.synchronous;
  const bt = conn.db.prepare("PRAGMA busy_timeout").get()?.timeout;
  conn.db.close();
  parentPort.postMessage(mode === journalMode && sync === 0 && bt === 0 ? "OK" : "BAD:" + mode + ":" + sync + ":" + bt);
} catch (error) {
  parentPort.postMessage("ERR(" + sqliteCode(error) + "):" + String(error));
}
`;

async function openConcurrently(
  path: string,
  journalMode: "wal" | "delete",
  count: number,
): Promise<string[]> {
  const barrier = new SharedArrayBuffer(8);
  const view = new Int32Array(barrier);
  const promises = Array.from(
    { length: count },
    () =>
      new Promise<string>((resolve, reject) => {
        const w = new Worker(OPEN_WORKER, {
          eval: true,
          workerData: { path, journalMode, barrier },
        });
        w.once("message", (msg: string) => resolve(msg));
        w.once("error", reject);
      }),
  );
  while (Atomics.load(view, 0) < count) Atomics.wait(view, 0, Atomics.load(view, 0), 5);
  Atomics.store(view, 1, 1);
  Atomics.notify(view, 1);
  return Promise.all(promises);
}

void test("case 4: 4 concurrent workers open a 0-byte WAL file and migrate WAL to DELETE with zero SQLITE_BUSY", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "projection-open-race-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const walFailures: string[] = [];
  for (let round = 0; round < 10; round++) {
    const walPath = join(root, `wal-${round}.sqlite`);
    writeFileSync(walPath, "", { mode: 0o600 });
    const outcomes = await openConcurrently(walPath, "wal", 4);
    for (const outcome of outcomes) {
      if (outcome !== "OK") walFailures.push(`wal round ${round}: ${outcome}`);
    }
  }
  assert.deepEqual(walFailures, []);

  const migrateFailures: string[] = [];
  for (let round = 0; round < 10; round++) {
    const migPath = join(root, `mig-${round}.lock.sqlite`);
    const seed = new DatabaseSync(migPath);
    seed.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO guard VALUES(1); PRAGMA user_version=1;",
    );
    seed.close();
    const outcomes = await openConcurrently(migPath, "delete", 4);
    for (const outcome of outcomes) {
      if (outcome !== "OK") migrateFailures.push(`migrate round ${round}: ${outcome}`);
    }
    const verify = new DatabaseSync(migPath);
    try {
      assert.equal(verify.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
      assert.equal(verify.prepare("PRAGMA user_version").get()?.user_version, 1);
    } finally {
      verify.close();
    }
  }
  assert.deepEqual(migrateFailures, []);
});
