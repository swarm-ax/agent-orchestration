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
  openStateStore,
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

  // Hold BEGIN IMMEDIATE on v3 for 140ms so attempt 0 (slice ~117ms of 350ms budget) hits SQLITE_BUSY
  // and retry 1 wakes up while DB is still v3 and migrates within the overall deadline.
  const holdCode = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("LOCKED\\n");
    setTimeout(() => { db.exec("ROLLBACK"); db.close(); process.exit(0); }, 140);
  `;
  const holder = spawn(process.execPath, ["--input-type=module", "-e", holdCode, v3Path], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once("data", () => resolve());
      holder.once("exit", (code) => reject(new Error(`holder exited early: ${String(code)}`)));
    });
    const migrated = openOrCreateLineageStore(v3Path, { nowMs: 800, busyTimeoutMs: 350 });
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

void test("R2-F2 (security): symlink swap during openBackoff retry is rejected without migrating foreign target", async () => {
  const dir = join(ROOT, "r2-f2-swap");
  const foreignDir = join(ROOT, "r2-f2-foreign");
  mkdirSync(dir, { recursive: true });
  mkdirSync(foreignDir, { recursive: true });

  const foreignV3 = join(foreignDir, "foreign-v3.db");
  const fDb = new DatabaseSync(foreignV3);
  const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  fDb.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
  fDb.prepare("INSERT INTO meta VALUES (1, 3, 10, 20)").run();
  fDb.close();
  chmodSync(foreignV3, 0o600);
  const foreignBefore = readFileSync(foreignV3);

  const halfWal = join(dir, "lineage.db");
  const hDb = new DatabaseSync(halfWal);
  hDb.exec("PRAGMA journal_mode=WAL");
  hDb.close();
  chmodSync(halfWal, 0o600);

  // Hold BEGIN IMMEDIATE so attempt 0 hits SQLITE_BUSY, then swap lineage.db for a symlink to foreignV3.
  const swapCode = `
    import { symlinkSync, unlinkSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    const [target, foreign] = process.argv.slice(1);
    const db = new DatabaseSync(target);
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("HELD\\n");
    setTimeout(() => {
      unlinkSync(target);
      symlinkSync(foreign, target);
    }, 30);
    setTimeout(() => { db.exec("ROLLBACK"); db.close(); process.exit(0); }, 180);
  `;
  const swapper = spawn(
    process.execPath,
    ["--input-type=module", "-e", swapCode, halfWal, foreignV3],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      swapper.stdout.once("data", () => resolve());
      swapper.once("exit", (code) => reject(new Error(`swapper exited early: ${String(code)}`)));
    });
    const res = openOrCreateLineageStore(halfWal, { nowMs: 999, busyTimeoutMs: 300 });
    assert.deepEqual(res, {
      kind: "error",
      reason: "state-store-unavailable",
      cause: "the state store cannot be opened",
      action: LINEAGE_ACTIONS.unreadable,
    });
    assert.deepEqual(readFileSync(foreignV3), foreignBefore);
  } finally {
    await new Promise<void>((resolve) =>
      swapper.exitCode !== null ? resolve() : swapper.once("close", () => resolve()),
    );
  }
});

void test("R2-F3: openBackoff honours a single overall deadline (< 2s) under held lock on migration & creation", async () => {
  const dir = join(ROOT, "r2-f3-deadline");
  mkdirSync(dir, { recursive: true });

  const v3Wal = join(dir, "v3-wal.db");
  const v3 = new DatabaseSync(v3Wal);
  v3.exec("PRAGMA journal_mode=WAL");
  const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  v3.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
  v3.prepare("INSERT INTO meta VALUES (1, 3, 1, 1)").run();
  v3.close();
  chmodSync(v3Wal, 0o600);

  const halfWal = join(dir, "half-wal.db");
  const h = new DatabaseSync(halfWal);
  h.exec("PRAGMA journal_mode=WAL");
  h.close();
  chmodSync(halfWal, 0o600);

  const holdScript = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("LOCKED\\n");
    process.stdin.resume();
    process.stdin.on("end", () => { db.exec("ROLLBACK"); db.close(); process.exit(0); });
  `;
  for (const target of [v3Wal, halfWal]) {
    const holder = spawn(process.execPath, ["--input-type=module", "-e", holdScript, target], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once("data", () => resolve());
        holder.once("exit", (code) => reject(new Error(`holder exited early: ${String(code)}`)));
      });
      const t0 = Date.now();
      const res = openOrCreateLineageStore(target, { nowMs: 999 });
      const elapsed = Date.now() - t0;
      assert.deepEqual(res, {
        kind: "error",
        reason: "state-store-locked",
        cause: "the state store is locked",
        action: LINEAGE_ACTIONS.locked,
      });
      assert.ok(elapsed >= 500 && elapsed < 2000, `${target}: expected <2000ms, got ${elapsed}ms`);
    } finally {
      holder.stdin.end();
      await new Promise<void>((resolve) => holder.once("close", () => resolve()));
    }
  }
});

void test("R2-F4: DELETE-mode v5 store reports state-store-unsupported in both reader and writer, untouched", () => {
  const dir = join(ROOT, "r2-f4-v5-delete");
  mkdirSync(dir, { recursive: true });
  const v5Del = join(dir, "v5-delete.db");
  const db = new DatabaseSync(v5Del);
  db.exec(STATE_STORE_SCHEMA_DDL);
  db.prepare("INSERT INTO meta VALUES (1, 5, 10, 20)").run();
  db.close();
  chmodSync(v5Del, 0o600);
  const before = readFileSync(v5Del);

  const expected = {
    kind: "error",
    reason: "state-store-unsupported",
    cause: "the state store has a newer or unknown schema",
    action: LINEAGE_ACTIONS.unsupported,
  };
  assert.deepEqual(openSafeLineageReader(v5Del), expected);
  assert.deepEqual(openOrCreateLineageStore(v5Del, { nowMs: 2 }), expected);
  assert.deepEqual(readFileSync(v5Del), before);
});

void test("R3-F2: busy_timeout is restored to full requested value after creation and v3 migration", () => {
  const dir = join(ROOT, "r3-f2-busy-restore");
  mkdirSync(dir, { recursive: true });
  const fresh = join(dir, "fresh.db");
  const created = openOrCreateLineageStore(fresh, { nowMs: 1, busyTimeoutMs: 600 });
  assert.equal(created.kind, "ok");
  try {
    assert.equal(created.store.db.prepare("PRAGMA busy_timeout").get()?.timeout, 600);
  } finally {
    created.store.close();
  }
  const v3Path = join(dir, "v3-mig.db");
  const seed = new DatabaseSync(v3Path);
  seed.exec("PRAGMA journal_mode=WAL");
  const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  seed.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
  seed.prepare("INSERT INTO meta VALUES (1, 3, 1, 1)").run();
  seed.close();
  chmodSync(v3Path, 0o600);
  const migrated = openOrCreateLineageStore(v3Path, { nowMs: 2, busyTimeoutMs: 600 });
  assert.equal(migrated.kind, "ok");
  try {
    assert.equal(migrated.store.db.prepare("PRAGMA busy_timeout").get()?.timeout, 600);
  } finally {
    migrated.store.close();
  }
});

void test("R3-F1: openStateStore beforeWrite hook aborts before WAL switch or DDL on swap", () => {
  const dir = join(ROOT, "r3-f1-before-write");
  mkdirSync(dir, { recursive: true });
  const v3Del = join(dir, "victim-v3.db");
  const seed = new DatabaseSync(v3Del);
  const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  seed.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
  seed.prepare("INSERT INTO meta VALUES (1, 3, 10, 20)").run();
  seed.close();
  chmodSync(v3Del, 0o600);
  const before = readFileSync(v3Del);

  assert.throws(
    () =>
      openStateStore(v3Del, {
        nowMs: 50,
        beforeWrite: () => {
          throw new Error("State store replaced");
        },
      }),
    (err: unknown) => err instanceof Error && err.message === "State store replaced",
  );
  assert.deepEqual(readFileSync(v3Del), before);
});

void test("Follow-up #861: concurrent DELETE-mode v3 migration and auxiliary churn never report unavailable", async () => {
  const dir = join(ROOT, "f861-churn");
  mkdirSync(dir, { recursive: true });
  const delV3 = join(dir, "del-v3.db");
  const seed = new DatabaseSync(delV3);
  const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  seed.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
  seed.prepare("INSERT INTO meta VALUES (1, 3, 10, 20)").run();
  seed.close();
  chmodSync(delV3, 0o600);

  const entry = new URL("./entry.ts", import.meta.url).href;
  const worker = `
    import { openOrCreateLineageStore, openSafeLineageReader } from ${JSON.stringify(entry)};
    const [dbPath, rounds] = process.argv.slice(1);
    for (let i = 0; i < Number(rounds); i++) {
      const w = openOrCreateLineageStore(dbPath, { nowMs: 100 + i });
      if (w.kind !== "ok") { console.error("W", i, JSON.stringify(w)); process.exit(1); }
      w.store.tx((db) => db.prepare("UPDATE meta SET updated_at_ms = ? WHERE singleton = 1").run(100 + i));
      w.store.close();
      const r = openSafeLineageReader(dbPath);
      if (r.kind !== "ok") { console.error("R", i, JSON.stringify(r)); process.exit(1); }
      r.store.read((db) => db.prepare("SELECT schema_version FROM meta").get());
      r.store.close();
    }
  `;
  const runs = await Promise.all(
    [0, 1, 2, 3].map(
      () =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", worker, delV3, "12"],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let stderr = "";
          child.stderr.on("data", (d: Buffer) => {
            stderr += d.toString("utf8");
          });
          child.on("close", (code) => resolve({ code, stderr }));
        }),
    ),
  );
  for (const r of runs) assert.equal(r.code, 0, r.stderr);
});

void test("2067-r1 F1 (data-loss): beforeWrite never drops POSIX locks; competing writer waits and marker survives", async () => {
  const dir = join(ROOT, "r1-f1-posix-lock");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "lineage.db");
  const resumePath = join(dir, "resume");
  const entry = new URL("./entry.ts", import.meta.url).href;
  const workerA = `
    import { existsSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { openOrCreateLineageStore } from ${JSON.stringify(entry)};
    const [target, resume] = process.argv.slice(1);
    const origPrepare = DatabaseSync.prototype.prepare;
    let paused = false;
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      if (!paused && String(sql).includes("sqlite_master")) {
        paused = true;
        process.stdout.write("PAUSED\\n");
        const sab = new Int32Array(new SharedArrayBuffer(4));
        const end = Date.now() + 5000;
        while (!existsSync(resume) && Date.now() < end) Atomics.wait(sab, 0, 0, 5);
      }
      return origPrepare.call(this, sql, ...rest);
    };
    const res = openOrCreateLineageStore(target, { nowMs: 1, busyTimeoutMs: 2000 });
    if (res.kind !== "ok") { console.error("A", JSON.stringify(res)); process.exit(1); }
    res.store.close();
  `;
  const workerB = `
    import { openOrCreateLineageStore } from ${JSON.stringify(entry)};
    const [target, mode] = process.argv.slice(1);
    const busyTimeoutMs = mode === "short" ? 80 : 2500;
    const res = openOrCreateLineageStore(target, { nowMs: 2, busyTimeoutMs });
    if (mode === "short") {
      process.stdout.write(JSON.stringify(res.kind === "ok" ? { kind: "ok" } : { kind: res.kind, reason: res.reason }));
      if (res.kind === "ok") res.store.close();
      process.exit(0);
    }
    if (res.kind !== "ok") { console.error("B", JSON.stringify(res)); process.exit(1); }
    res.store.tx((db) => {
      db.prepare("INSERT INTO rollup_cursors(stream_name, last_seq, updated_at_ms) VALUES ('f1_marker', 7, 2)").run();
    });
    res.store.close();
  `;
  const a = spawn(process.execPath, ["--input-type=module", "-e", workerA, dbPath, resumePath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let aErr = "";
  a.stderr.on("data", (d: Buffer) => {
    aErr += d.toString("utf8");
  });
  try {
    await new Promise<void>((resolve, reject) => {
      a.stdout.on("data", (d: Buffer) => {
        if (d.toString("utf8").includes("PAUSED")) resolve();
      });
      a.once("exit", (code) =>
        reject(new Error(`worker A exited early (${String(code)}): ${aErr}`)),
      );
    });
    // While A is paused inside BEGIN IMMEDIATE, a short-timeout competing writer MUST see a held lock.
    const bShort = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve) => {
        const c = spawn(process.execPath, ["--input-type=module", "-e", workerB, dbPath, "short"], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let [stdout, stderr] = ["", ""];
        c.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        c.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        c.on("close", (code) => resolve({ code, stdout, stderr }));
      },
    );
    assert.equal(bShort.code, 0, bShort.stderr);
    assert.deepEqual(JSON.parse(bShort.stdout), { kind: "error", reason: "state-store-locked" });

    // Start a competing writer B that waits for A, then resume A: both finish ok and B's marker survives.
    const bWaitPromise = new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", workerB, dbPath, "wait"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      c.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      c.on("close", (code) => resolve({ code, stderr }));
    });
    await new Promise((r) => setTimeout(r, 120));
    writeFileSync(resumePath, "go\n");
    const [aCode, bWait] = await Promise.all([
      new Promise<number | null>((resolve) => a.on("close", resolve)),
      bWaitPromise,
    ]);
    assert.equal(aCode, 0, aErr);
    assert.equal(bWait.code, 0, bWait.stderr);
  } finally {
    writeFileSync(resumePath, "go\n");
    if (a.exitCode === null) a.kill("SIGTERM");
  }
  const verify = openSafeLineageReader(dbPath);
  assert.equal(verify.kind, "ok");
  try {
    const count = Number(
      verify.store.db
        .prepare("SELECT count(*) AS n FROM rollup_cursors WHERE stream_name = 'f1_marker'")
        .get()?.n,
    );
    assert.equal(count, 1);
  } finally {
    verify.store.close();
  }
});

void test("2067-r1 F2: DELETE-mode foreign and malformed-meta DBs return error without switching to WAL", () => {
  const dir = join(ROOT, "r1-f2-delete-foreign");
  mkdirSync(dir, { recursive: true });
  for (const [name, ddl] of [
    ["foreign.db", "CREATE TABLE foreign_tbl(id INTEGER)"],
    ["malformed-meta.db", "CREATE TABLE meta(x TEXT)"],
  ] as const) {
    const p = join(dir, name);
    const db = new DatabaseSync(p);
    db.exec(ddl);
    db.close();
    chmodSync(p, 0o600);
    const before = readFileSync(p);
    assert.deepEqual(openOrCreateLineageStore(p, { nowMs: 5 }), {
      kind: "error",
      reason: "state-store-unavailable",
      cause: "the state store cannot be opened",
      action: LINEAGE_ACTIONS.unreadable,
    });
    assert.deepEqual(readFileSync(p), before, `${name} bytes mutated`);
  }
});
