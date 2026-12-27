// S1 openOrCreateLineageStore & openSafeLineageReader tests (T8, T9, T10, T11, T16, T17).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, mock, test } from "node:test";

import {
  classifyLineageOpenError,
  DEFAULT_LINEAGE_BUSY_TIMEOUT_MS,
  LINEAGE_ACTIONS,
  listRecentPrLineage,
  openExistingStore,
  openOrCreateLineageStore,
  openSafeLineageReader,
  openStateStore,
  recordInferredLineage,
  resolveLineageStart,
  STATE_STORE_META_DDL,
  STATE_STORE_SCHEMA_DDL,
  STATE_STORE_SCHEMA_VERSION,
  validateSnapshotFiles,
} from "./entry.ts";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "ao-s1-open-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const ENTRY = new URL("./entry.ts", import.meta.url).href;

const modeOf = (p: string): number => lstatSync(p).mode & 0o777;

function makeLegacyDb(path: string, version: 1 | 2 | 3): void {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL");
  if (version === 1) {
    db.exec(STATE_STORE_META_DDL);
  } else if (version === 2) {
    const cut = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS etag_cache");
    db.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut));
  } else {
    const cut = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
    db.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut));
  }
  db.prepare("INSERT INTO meta VALUES (1, ?, 10, 20)").run(version);
  db.close();
  chmodSync(path, 0o600);
}

void test("T8: POSIX permissions create 0700/0600, accept 0775/0755 parents, reject 0644/symlink/hardlink/FIFO", () => {
  // 1. Creation in a new directory creates dir 0700 and db/-wal/-shm 0600.
  const freshDir = join(ROOT, "t8-new-dir");
  const freshDb = join(freshDir, "lineage.db");
  const created = openOrCreateLineageStore(freshDb, { nowMs: 100 });
  assert.equal(created.kind, "ok");
  try {
    assert.equal(modeOf(freshDir), 0o700);
    assert.equal(modeOf(freshDb), 0o600);
    for (const suffix of ["-wal", "-shm"]) {
      const side = `${freshDb}${suffix}`;
      if (existsSync(side)) assert.equal(modeOf(side), 0o600, suffix);
    }
  } finally {
    created.store.close();
  }

  // 2. Existing parent directories 0775 (umask 0002) and 0755 owned by current uid are accepted.
  for (const [label, dirMode] of [
    ["0775", 0o775],
    ["0755", 0o755],
  ] as const) {
    const dir = join(ROOT, `t8-parent-${label}`);
    mkdirSync(dir);
    chmodSync(dir, dirMode);
    assert.equal(modeOf(dir), dirMode);
    const db = join(dir, "lineage.db");
    const res = openOrCreateLineageStore(db, { nowMs: 100 });
    assert.equal(res.kind, "ok", label);
    res.store.close();
    assert.equal(modeOf(db), 0o600, label);
  }

  // 3. Reject 0644, symlink, hard-link (nlink > 1), and FIFO without hanging or modifying bytes.
  const rejectDir = join(ROOT, "t8-reject");
  mkdirSync(rejectDir);
  const bad644 = join(rejectDir, "mode644.db");
  const ok0 = openOrCreateLineageStore(bad644, { nowMs: 1 });
  assert.equal(ok0.kind, "ok");
  ok0.store.close();
  chmodSync(bad644, 0o644);
  const before644 = readFileSync(bad644);
  const r644 = openOrCreateLineageStore(bad644, { nowMs: 2 });
  assert.equal(r644.kind, "error");
  assert.equal(r644.cause, "the state store cannot be opened");
  assert.equal(r644.action, LINEAGE_ACTIONS.unreadable);
  assert.deepEqual(readFileSync(bad644), before644);

  const sym = join(rejectDir, "sym.db");
  symlinkSync(freshDb, sym);
  const rSym = openOrCreateLineageStore(sym, { nowMs: 2 });
  assert.equal(rSym.kind, "error");
  assert.equal(rSym.action, LINEAGE_ACTIONS.unreadable);

  const hardTarget = join(rejectDir, "hard-a.db");
  const okHard = openOrCreateLineageStore(hardTarget, { nowMs: 1 });
  assert.equal(okHard.kind, "ok");
  okHard.store.close();
  const hardAlias = join(rejectDir, "hard-b.db");
  linkSync(hardTarget, hardAlias);
  const rHard = openOrCreateLineageStore(hardTarget, { nowMs: 2 });
  assert.equal(rHard.kind, "error");
  assert.equal(rHard.action, LINEAGE_ACTIONS.unreadable);

  const fifo = join(rejectDir, "pipe.db");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const rFifo = openOrCreateLineageStore(fifo, { nowMs: 2 });
  assert.equal(rFifo.kind, "error");
  assert.equal(rFifo.action, LINEAGE_ACTIONS.unreadable);
});

void test("T9: 4 concurrent processes creating lineage.db for 2 repos converge cleanly with 0600 WAL v4", async () => {
  const dir = join(ROOT, "t9-race");
  const dbPath = join(dir, "lineage.db");
  const workerCode = `
    import { openOrCreateLineageStore, recordInferredLineage } from ${JSON.stringify(ENTRY)};
    const [dbPath, repo, prRef, head] = process.argv.slice(1);
    const opened = openOrCreateLineageStore(dbPath, { nowMs: 1000 });
    if (opened.kind !== "ok") {
      console.error(JSON.stringify(opened));
      process.exit(1);
    }
    try {
      recordInferredLineage(opened.store, {
        repo,
        prRef,
        prodFiles: ["src/a.ts"],
        prodLoc: 10,
        linkedIssues: [],
        closedHeadSha: head,
        nowMs: 1000,
      });
    } finally {
      opened.store.close();
    }
  `;
  const specs = [
    ["repo-a", "PR-1", "a".repeat(40)],
    ["repo-a", "PR-2", "b".repeat(40)],
    ["repo-b", "PR-1", "c".repeat(40)],
    ["repo-b", "PR-2", "d".repeat(40)],
  ] as const;
  const results = await Promise.all(
    specs.map(
      ([repo, prRef, head]) =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", workerCode, dbPath, repo, prRef, head],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let stderr = "";
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          child.on("close", (code) => resolve({ code, stderr }));
        }),
    ),
  );
  for (const r of results) assert.equal(r.code, 0, r.stderr);
  assert.equal(modeOf(dir), 0o700);
  assert.equal(modeOf(dbPath), 0o600);
  assert.equal(existsSync(`${dbPath}.reviews.lock.sqlite`), false);
  const check = openSafeLineageReader(dbPath);
  assert.equal(check.kind, "ok");
  try {
    const repoA = listRecentPrLineage(check.store, "repo-a", 0)
      .map((e) => e.prRef)
      .sort();
    const repoB = listRecentPrLineage(check.store, "repo-b", 0)
      .map((e) => e.prRef)
      .sort();
    assert.deepEqual(repoA, ["PR-1", "PR-2"]);
    assert.deepEqual(repoB, ["PR-1", "PR-2"]);
  } finally {
    check.store.close();
  }
});

void test("T10: v1/v2/v3 migrate atomically on writer while reader reports outdated; v5 rejected untouched", () => {
  const dir = join(ROOT, "t10-mig");
  mkdirSync(dir);
  for (const version of [1, 2, 3] as const) {
    const dbPath = join(dir, `v${version}.db`);
    makeLegacyDb(dbPath, version);
    // Pure reader does not migrate and reports outdated with fixed action.
    const reader = openSafeLineageReader(dbPath);
    assert.equal(reader.kind, "error", `v${version} reader`);
    assert.equal(reader.reason, "state-store-outdated");
    assert.equal(reader.cause, "the state store predates the v4 lineage tables");
    assert.equal(reader.action, LINEAGE_ACTIONS.outdated);
    // Writer migrates to v4 preserving meta.created_at_ms = 10 and 0600 permissions.
    const writer = openOrCreateLineageStore(dbPath, { nowMs: 500 });
    assert.equal(writer.kind, "ok", `v${version} writer`);
    try {
      const meta = writer.store.db
        .prepare("SELECT schema_version, created_at_ms FROM meta WHERE singleton = 1")
        .get();
      assert.equal(meta?.schema_version, STATE_STORE_SCHEMA_VERSION);
      assert.equal(meta.created_at_ms, 10);
    } finally {
      writer.store.close();
    }
    assert.equal(modeOf(dbPath), 0o600);
  }
  // Non-WAL (DELETE journal mode) valid v3 store also migrates cleanly to WAL v4 at 0600.
  const delPath = join(dir, "v3-delete.db");
  const delDb = new DatabaseSync(delPath);
  const cut3 = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS pr_lineage");
  delDb.exec(STATE_STORE_SCHEMA_DDL.slice(0, cut3));
  delDb.prepare("INSERT INTO meta VALUES (1, 3, 15, 25)").run();
  delDb.close();
  chmodSync(delPath, 0o600);
  const delMig = openOrCreateLineageStore(delPath, { nowMs: 600 });
  assert.equal(delMig.kind, "ok");
  try {
    assert.equal(delMig.store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    const meta = delMig.store.db.prepare("SELECT schema_version, created_at_ms FROM meta").get();
    assert.equal(meta?.schema_version, STATE_STORE_SCHEMA_VERSION);
    assert.equal(meta.created_at_ms, 15);
  } finally {
    delMig.store.close();
  }
  assert.equal(modeOf(delPath), 0o600);

  // Future v5 schema is rejected untouched by both reader and writer.
  const v5Path = join(dir, "v5.db");
  const base = openOrCreateLineageStore(v5Path, { nowMs: 1 });
  assert.equal(base.kind, "ok");
  base.store.db.prepare("UPDATE meta SET schema_version = 5 WHERE singleton = 1").run();
  base.store.close();
  const before = readFileSync(v5Path);
  for (const res of [
    openSafeLineageReader(v5Path),
    openOrCreateLineageStore(v5Path, { nowMs: 2 }),
  ]) {
    assert.equal(res.kind, "error");
    assert.equal(res.reason, "state-store-unsupported");
    assert.equal(res.cause, "the state store has a newer or unknown schema");
    assert.equal(res.action, LINEAGE_ACTIONS.unsupported);
  }
  assert.deepEqual(readFileSync(v5Path), before);
});

void test("T11: corrupt or truncated files remain byte-identical with fixed warning and action", () => {
  const dir = join(ROOT, "t11-corrupt");
  mkdirSync(dir);
  const textCorrupt = join(dir, "text.db");
  writeFileSync(textCorrupt, "not sqlite\n", { mode: 0o600 });
  chmodSync(textCorrupt, 0o600);
  const truncPath = join(dir, "trunc.db");
  const seed = openStateStore(truncPath, { nowMs: 1 });
  seed.close();
  const raw = readFileSync(truncPath);
  writeFileSync(truncPath, raw.subarray(0, 120), { mode: 0o600 });
  chmodSync(truncPath, 0o600);
  for (const file of [textCorrupt, truncPath]) {
    const before = readFileSync(file);
    for (const res of [openSafeLineageReader(file), openOrCreateLineageStore(file, { nowMs: 2 })]) {
      assert.equal(res.kind, "error", file);
      assert.equal(res.cause, "the state store cannot be opened");
      assert.equal(res.action, LINEAGE_ACTIONS.unreadable);
    }
    assert.deepEqual(readFileSync(file), before, file);
  }
});

void test("T16: fast-path open runs neither journal_mode=WAL nor BEGIN IMMEDIATE; busy timeout is 750ms under held lock", async () => {
  const dir = join(ROOT, "t16-fast");
  mkdirSync(dir);
  const dbPath = join(dir, "lineage.db");
  const init = openOrCreateLineageStore(dbPath, { nowMs: 1 });
  assert.equal(init.kind, "ok");
  init.store.close();

  // 1. Intercept DatabaseSync.prototype.exec during steady-state open.
  const executed: string[] = [];
  type SqliteProto = { exec: (sql: string) => void };
  const proto: SqliteProto = DatabaseSync.prototype;
  const { exec: origExec } = proto;
  proto.exec = function (this: DatabaseSync, sql: string) {
    executed.push(sql);
    origExec.call(this, sql);
  };
  let steady: ReturnType<typeof openOrCreateLineageStore>;
  try {
    steady = openOrCreateLineageStore(dbPath, { nowMs: 2 });
  } finally {
    proto.exec = origExec;
  }
  assert.equal(steady.kind, "ok");
  try {
    assert.equal(
      executed.some((s) => s.toUpperCase().includes("JOURNAL_MODE=WAL")),
      false,
      JSON.stringify(executed),
    );
    assert.equal(
      executed.some((s) => s.toUpperCase().includes("BEGIN IMMEDIATE")),
      false,
      JSON.stringify(executed),
    );
    const timeout = steady.store.db.prepare("PRAGMA busy_timeout").get()?.timeout;
    assert.equal(timeout, DEFAULT_LINEAGE_BUSY_TIMEOUT_MS);
    assert.equal(DEFAULT_LINEAGE_BUSY_TIMEOUT_MS, 750);
  } finally {
    steady.store.close();
  }
  // openExistingStore honours explicit busyTimeoutMs option.
  const custom = openExistingStore(dbPath, { busyTimeoutMs: 321 });
  try {
    assert.equal(custom.db.prepare("PRAGMA busy_timeout").get()?.timeout, 321);
  } finally {
    custom.close();
  }

  // 2. Under BEGIN EXCLUSIVE held by another process: WAL open succeeds immediately (no EXCLUSIVE
  // lock on open), the tx uses the default SQLite busy budget and the real error classifies as
  // state-store-locked. A DELETE-mode store reports the lock during open using that same budget.
  const holderScript = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN EXCLUSIVE");
    process.stdout.write("LOCKED\\n");
    process.stdin.resume();
    process.stdin.on("end", () => { db.exec("ROLLBACK"); db.close(); process.exit(0); });
  `;
  const runWithHolder = async (target: string, body: () => void) => {
    const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript, target], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once("data", () => resolve());
        holder.once("exit", (code) => reject(new Error(`holder exited early: ${String(code)}`)));
      });
      body();
    } finally {
      holder.stdin.end();
      await new Promise<void>((resolve) => holder.once("close", () => resolve()));
    }
  };
  await runWithHolder(dbPath, () => {
    const res = openOrCreateLineageStore(dbPath, { nowMs: 3 });
    assert.equal(res.kind, "ok");
    let caught: unknown;
    try {
      assert.equal(res.store.db.prepare("PRAGMA busy_timeout").get()?.timeout, 750);
      res.store.tx((db) => {
        db.prepare("UPDATE meta SET updated_at_ms = 3 WHERE singleton = 1").run();
      });
    } catch (err) {
      caught = err;
    } finally {
      res.store.close();
    }
    assert.ok(caught !== undefined, "expected SQLITE_BUSY from tx under held EXCLUSIVE lock");
    const classified = classifyLineageOpenError(caught);
    assert.deepEqual(classified, {
      kind: "error",
      reason: "state-store-locked",
      cause: "the state store is locked",
      action: LINEAGE_ACTIONS.locked,
    });
  });

  // Also drive openOrCreateLineageStore itself hitting SQLITE_BUSY (DELETE-mode locked store).
  const lockedDel = join(dir, "locked-delete.db");
  const delSeed = new DatabaseSync(lockedDel);
  delSeed.exec(STATE_STORE_SCHEMA_DDL);
  delSeed.prepare("INSERT INTO meta VALUES (1, 4, 1, 1)").run();
  delSeed.close();
  chmodSync(lockedDel, 0o600);
  await runWithHolder(lockedDel, () => {
    const clock = mock.method(Date, "now", () => 3);
    const sql = mock.method(DatabaseSync.prototype, "exec");
    let res;
    try {
      res = openOrCreateLineageStore(lockedDel, { nowMs: 3 });
    } finally {
      sql.mock.restore();
      clock.mock.restore();
    }
    const budgets = sql.mock.calls
      .map(({ arguments: [statement] }) => statement)
      .filter((statement) => statement.startsWith("PRAGMA busy_timeout="));
    assert.deepEqual(budgets, ["PRAGMA busy_timeout=750"]);
    assert.deepEqual(res, {
      kind: "error",
      reason: "state-store-locked",
      cause: "the state store is locked",
      action: LINEAGE_ACTIONS.locked,
    });
  });
});

void test("T17: openSafeLineageReader short-circuits ENOENT with zero files and rejects FIFO/symlink/hardlink/0644", () => {
  const dir = join(ROOT, "t17-reader");
  mkdirSync(dir);
  const missing = join(dir, "missing.db");
  assert.deepEqual(openSafeLineageReader(missing), { kind: "missing" });
  assert.deepEqual(readdirSync(dir), []);

  const real = join(dir, "real.db");
  const init = openOrCreateLineageStore(real, { nowMs: 1 });
  assert.equal(init.kind, "ok");
  init.store.close();

  const fifo = join(dir, "r.fifo");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const sym = join(dir, "r.sym");
  symlinkSync(real, sym);
  const hardA = join(dir, "r-hard-a.db");
  const hardInit = openOrCreateLineageStore(hardA, { nowMs: 1 });
  assert.equal(hardInit.kind, "ok");
  hardInit.store.close();
  linkSync(hardA, join(dir, "r-hard-b.db"));
  const mode644 = join(dir, "r-644.db");
  const mInit = openOrCreateLineageStore(mode644, { nowMs: 1 });
  assert.equal(mInit.kind, "ok");
  mInit.store.close();
  chmodSync(mode644, 0o644);

  for (const target of [fifo, sym, hardA, mode644]) {
    const res = openSafeLineageReader(target);
    assert.equal(res.kind, "error", target);
    assert.equal(res.action, LINEAGE_ACTIONS.unreadable, target);
    assert.equal(existsSync(`${target}-shm`), false, `${target}-shm`);
    assert.equal(existsSync(`${target}-wal`), false, `${target}-wal`);
    assert.equal(validateSnapshotFiles(target), "unsafe", target);
  }
  // T7 (store-level): missing parent dir + missing file has zero side-effects.
  const absentDir = join(ROOT, "t7-absent-dir");
  const absentDb = join(absentDir, "lineage.db");
  assert.deepEqual(openSafeLineageReader(absentDb), { kind: "missing" });
  assert.equal(validateSnapshotFiles(absentDb), "missing");
  assert.equal(existsSync(absentDir), false);
});

void test("T14 (store-level): cold start ENOENT stays silent, first writer creates 0600 v4, successor inherits v2 r1", () => {
  const dir = join(ROOT, "t14-cold");
  const dbPath = join(dir, "lineage.db");
  assert.deepEqual(openSafeLineageReader(dbPath), { kind: "missing" });
  assert.equal(existsSync(dir), false);
  const w = openOrCreateLineageStore(dbPath, { nowMs: 100 });
  assert.equal(w.kind, "ok");
  try {
    recordInferredLineage(w.store, {
      repo: "demo",
      prRef: "PR-1",
      prodFiles: ["src/a.ts"],
      prodLoc: 10,
      linkedIssues: [],
      closedHeadSha: "a".repeat(40),
      nowMs: 100,
    });
  } finally {
    w.store.close();
  }
  assert.equal(modeOf(dir), 0o700);
  assert.equal(modeOf(dbPath), 0o600);
  const r = openSafeLineageReader(dbPath);
  assert.equal(r.kind, "ok");
  try {
    const start = resolveLineageStart(
      { ok: true, store: r.store },
      { repo: "demo", prRef: "PR-2", prodFiles: ["src/a.ts"], prodLoc: 12, linkedIssues: [] },
    );
    assert.equal(start.status, "lineage");
    assert.equal(start.depth, 1);
    assert.equal(start.version, 2);
    assert.equal(start.scopeRatchet, true);
  } finally {
    r.store.close();
  }
});
