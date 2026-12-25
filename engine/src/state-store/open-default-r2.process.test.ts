// S1a round-2 regression tests for open-default.ts (F1, F4, F5, openBackoff migration race, strict reader mode).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import {
  LINEAGE_ACTIONS,
  openOrCreateLineageStore,
  openSafeLineageReader,
  STATE_STORE_SCHEMA_DDL,
  STATE_STORE_SCHEMA_VERSION,
  validateSnapshotFiles,
} from "./entry.ts";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "ao-s1-r2-open-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));

void test("F1 (opener/reader/snapshot): ENOTDIR, EACCES, and ENAMETOOLONG return typed errors without throwing", () => {
  const dir = join(ROOT, "f1-fs");
  mkdirSync(dir, { recursive: true });
  const regular = join(dir, "file");
  writeFileSync(regular, "x");
  const denied = join(dir, "denied");
  mkdirSync(denied, { mode: 0o700 });
  const longPath = join(dir, "a".repeat(300), "lineage.db");
  const notDirPath = join(regular, "lineage.db");
  const deniedPath = join(denied, "lineage.db");

  chmodSync(denied, 0o000);
  try {
    for (const target of [notDirPath, deniedPath, longPath]) {
      const w = openOrCreateLineageStore(target, { nowMs: 1 });
      assert.equal(w.kind, "error", target);
      assert.equal(w.cause.includes(dir), false, target);
      assert.equal(w.action.includes(dir), false, target);

      const r = openSafeLineageReader(target);
      assert.equal(r.kind, "error", target);
      assert.equal(r.reason, "state-store-unavailable", target);
      assert.equal(r.cause.includes(dir), false, target);
      assert.equal(r.action.includes(dir), false, target);

      assert.equal(validateSnapshotFiles(target), "unsafe", target);
    }
  } finally {
    chmodSync(denied, 0o700);
  }
});

void test("F4: 4096-byte WAL file mid-creation (no meta table) completes cleanly without advising to move it aside", async () => {
  const dir = join(ROOT, "f4-window");
  mkdirSync(dir, { recursive: true });

  // Part A: empty 4096-byte WAL file with zero user tables (post-PRAGMA journal_mode=WAL window).
  const emptyWal = join(dir, "empty-wal.db");
  const seed = new DatabaseSync(emptyWal);
  seed.exec("PRAGMA journal_mode=WAL");
  seed.close();
  chmodSync(emptyWal, 0o600);
  const recovered = openOrCreateLineageStore(emptyWal, { nowMs: 42 });
  assert.equal(recovered.kind, "ok");
  try {
    const meta = recovered.store.db.prepare("SELECT schema_version FROM meta").get();
    assert.equal(meta?.schema_version, STATE_STORE_SCHEMA_VERSION);
  } finally {
    recovered.store.close();
  }

  // Part B: creator holds BEGIN IMMEDIATE right after WAL switch, then commits v4 after 120ms.
  const racingWal = join(dir, "racing-wal.db");
  const rSeed = new DatabaseSync(racingWal);
  rSeed.exec("PRAGMA journal_mode=WAL");
  rSeed.close();
  chmodSync(racingWal, 0o600);
  const creatorCode = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("HELD\\n");
    setTimeout(() => {
      db.exec(${JSON.stringify(STATE_STORE_SCHEMA_DDL)});
      db.prepare("INSERT INTO meta VALUES (1, 4, 777, 777)").run();
      db.exec("COMMIT");
      db.close();
      process.exit(0);
    }, 120);
  `;
  const creator = spawn(process.execPath, ["--input-type=module", "-e", creatorCode, racingWal], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      creator.stdout.once("data", () => resolve());
      creator.once("exit", (code) => reject(new Error(`creator exited early: ${String(code)}`)));
    });
    const opened = openOrCreateLineageStore(racingWal, { nowMs: 999, busyTimeoutMs: 400 });
    assert.equal(opened.kind, "ok");
    try {
      const meta = opened.store.db.prepare("SELECT created_at_ms FROM meta").get();
      assert.equal(meta?.created_at_ms, 777);
    } finally {
      opened.store.close();
    }
  } finally {
    await new Promise<void>((resolve) =>
      creator.exitCode !== null ? resolve() : creator.once("close", () => resolve()),
    );
  }

  // Part C: negative control — a foreign SQLite DB with non-meta table stays rejected & byte-identical.
  const foreign = join(dir, "foreign.db");
  const fDb = new DatabaseSync(foreign);
  fDb.exec("PRAGMA journal_mode=WAL; CREATE TABLE foreign_tbl(id INTEGER PRIMARY KEY);");
  fDb.close();
  chmodSync(foreign, 0o600);
  const before = readFileSync(foreign);
  const res = openOrCreateLineageStore(foreign, { nowMs: 1 });
  assert.equal(res.kind, "error");
  assert.equal(res.reason, "state-store-unavailable");
  assert.deepEqual(readFileSync(foreign), before);
});

void test("F5: pure reader on a valid DELETE-mode v3 store reports state-store-outdated, not unavailable", () => {
  const dir = join(ROOT, "f5-delete-v3");
  mkdirSync(dir, { recursive: true });
  const delPath = join(dir, "v3-delete.db");
  const db = new DatabaseSync(delPath);
  const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  db.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
  db.prepare("INSERT INTO meta VALUES (1, 3, 15, 25)").run();
  db.close();
  chmodSync(delPath, 0o600);
  const before = readFileSync(delPath);

  const reader = openSafeLineageReader(delPath);
  assert.deepEqual(reader, {
    kind: "error",
    reason: "state-store-outdated",
    cause: "the state store predates the v4 lineage tables",
    action: LINEAGE_ACTIONS.outdated,
  });
  assert.deepEqual(readFileSync(delPath), before);
});

void test("Gap 1b: concurrent v3->v4 migration under brief write lock retries cleanly instead of aborting outdated", async () => {
  const dir = join(ROOT, "gap1b-mig-race");
  mkdirSync(dir, { recursive: true });
  const v3Path = join(dir, "v3-wal.db");
  const db = new DatabaseSync(v3Path);
  db.exec("PRAGMA journal_mode=WAL");
  const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  db.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
  db.prepare("INSERT INTO meta VALUES (1, 3, 55, 55)").run();
  db.close();
  chmodSync(v3Path, 0o600);

  // Hold BEGIN IMMEDIATE on v3 for 90ms so attempt 0 (busyTimeoutMs=30) hits SQLITE_BUSY and retry 1 still sees v3.
  const holdCode = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("LOCKED\\n");
    setTimeout(() => { db.exec("ROLLBACK"); db.close(); process.exit(0); }, 90);
  `;
  const holder = spawn(process.execPath, ["--input-type=module", "-e", holdCode, v3Path], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once("data", () => resolve());
      holder.once("exit", (code) => reject(new Error(`holder exited early: ${String(code)}`)));
    });
    const migrated = openOrCreateLineageStore(v3Path, { nowMs: 800, busyTimeoutMs: 30 });
    assert.equal(migrated.kind, "ok");
    try {
      const meta = migrated.store.db
        .prepare("SELECT schema_version, created_at_ms FROM meta")
        .get();
      assert.equal(meta?.schema_version, STATE_STORE_SCHEMA_VERSION);
      assert.equal(meta.created_at_ms, 55);
    } finally {
      migrated.store.close();
    }
  } finally {
    await new Promise<void>((resolve) =>
      holder.exitCode !== null ? resolve() : holder.once("close", () => resolve()),
    );
  }
});

void test("Note 5: hardened reader accepts only 0400/0600 and rejects 0500/0700 executable files", () => {
  const dir = join(ROOT, "note5-reader-mode");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "lineage.db");
  const init = openOrCreateLineageStore(dbPath, { nowMs: 1 });
  assert.equal(init.kind, "ok");
  init.store.close();

  for (const badMode of [0o500, 0o700]) {
    chmodSync(dbPath, badMode);
    const r = openSafeLineageReader(dbPath);
    assert.equal(r.kind, "error", `mode 0o${badMode.toString(8)}`);
    assert.equal(r.reason, "state-store-unavailable", `mode 0o${badMode.toString(8)}`);
    assert.equal(validateSnapshotFiles(dbPath), "unsafe", `mode 0o${badMode.toString(8)}`);
  }
  chmodSync(dbPath, 0o600);
});
