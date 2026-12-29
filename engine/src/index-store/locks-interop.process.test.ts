import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { tryLockDb } from "../commands/shared/lock-db.ts";
import { openProjectionWithMode } from "../projection/sqlite.ts";
import { acquireLockDb, busy, deadline } from "./locks.ts";

const SCRIPTS_DIR = resolve(import.meta.dirname, "../../../skills/agent-orchestration/scripts");

const PY_HOLDER = `
import sys
sys.path.insert(0, sys.argv[1])
import orch_ledger
path = sys.argv[2]
with orch_ledger._sqlite_lock(path, blocking=False) as got:
    if not got:
        print("BUSY", flush=True)
        sys.exit(0)
    print("HELD", flush=True)
    sys.stdin.readline()
print("RELEASED", flush=True)
`;

function spawnPythonLock(path: string): {
  ready: Promise<string>;
  exited: Promise<number | null>;
  release: () => Promise<string>;
} {
  const child = spawn("python3", ["-c", PY_HOLDER, SCRIPTS_DIR, path], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  let readyState: string | undefined;
  child.stderr.on("data", (d: Buffer) => {
    err += d.toString("utf8");
  });
  const exited = new Promise<number | null>((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", (code) => resolveExit(code));
  });
  const ready = new Promise<string>((resolveReady, rejectReady) => {
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
      const line = out.split("\n")[0];
      if ((line === "HELD" || line === "BUSY") && readyState === undefined) {
        readyState = line;
        resolveReady(line);
      }
    });
    exited.then((code) => {
      if (!out.includes("\n")) rejectReady(new Error(`python exited ${code}: ${err}`));
    }, rejectReady);
  });
  const release = async (): Promise<string> => {
    const state = await ready;
    if (state === "BUSY") {
      const code = await exited;
      if (code !== 0) throw new Error(`python exited ${code}: ${err}`);
      return out.trim();
    }
    const stdinError = new Promise<never>((_, rejectStdin) => {
      child.stdin.once("error", rejectStdin);
    });
    child.stdin.end("\n");
    const code = await Promise.race([exited, stdinError]);
    const trimmed = out.trim();
    if (code !== 0) throw new Error(`python exited ${code}: ${err}`);
    if (!trimmed.split("\n").includes("RELEASED")) {
      throw new Error(`python exited without RELEASED: ${trimmed}`);
    }
    return trimmed;
  };
  return { ready, exited, release };
}

void test("interop: new acquireLockDb (DELETE) shares lock files with Python orch_ledger._sqlite_lock", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "locks-interop-py-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Python creates and holds first; new TS must see BUSY, then take over cleanly in DELETE mode.
  const pyFirst = join(root, "py-first.lock.sqlite");
  const holder = spawnPythonLock(pyFirst);
  assert.equal(await holder.ready, "HELD");
  assert.equal(tryLockDb(pyFirst), undefined);
  assert.throws(
    () =>
      acquireLockDb(pyFirst, {
        limit: deadline({ timeout: 5000, min: 5, max: 20 }),
        election: true,
      }),
    busy,
  );
  await holder.release();

  const tsAfterPy = acquireLockDb(pyFirst, {
    limit: deadline({ timeout: 5000, min: 5, max: 20 }),
    election: true,
  });
  assert.equal(tsAfterPy.journalMode, "delete");
  assert.equal(lstatSync(pyFirst).mode & 0o077, 0);
  // While new TS holds the lock, Python non-blocking probe must report BUSY.
  const pyProbe = spawnPythonLock(pyFirst);
  assert.equal(await pyProbe.ready, "BUSY");
  await pyProbe.release();
  tsAfterPy.release();

  const tsExited = acquireLockDb(pyFirst, {
    limit: deadline({ timeout: 5000, min: 5, max: 20 }),
    election: true,
  });
  const pyExitedProbe = spawnPythonLock(pyFirst);
  assert.equal(await pyExitedProbe.ready, "BUSY");
  assert.equal(await pyExitedProbe.exited, 0);
  assert.equal(await pyExitedProbe.release(), "BUSY");
  tsExited.release();

  // 2. New TS creates and holds a fresh lock; Python must see BUSY, then acquire and read guard after release.
  const tsFirst = join(root, "ts-first.lock.sqlite");
  const tsHolder = acquireLockDb(tsFirst, {
    limit: deadline({ timeout: 5000, min: 5, max: 20 }),
    election: true,
  });
  assert.equal(tsHolder.journalMode, "delete");
  const pyBlocked = spawnPythonLock(tsFirst);
  assert.equal(await pyBlocked.ready, "BUSY");
  await pyBlocked.release();
  tsHolder.release();

  const pyAfterTs = spawnPythonLock(tsFirst);
  assert.equal(await pyAfterTs.ready, "HELD");
  await pyAfterTs.release();
  const verify = new DatabaseSync(tsFirst);
  try {
    assert.equal(verify.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
    assert.equal(verify.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.deepEqual(
      verify
        .prepare("SELECT id FROM guard")
        .all()
        .map((r) => r.id),
      [1],
    );
  } finally {
    verify.close();
  }
});

/** Mirrors pre-#2180 acquireLockDb: WAL mode on SQLite >= 3.51.3 with COMMIT+BEGIN IMMEDIATE. */
function oldAcquireWal(path: string): DatabaseSync {
  const conn = openProjectionWithMode(path, { journalMode: "wal", openBusyTimeout: 1000 });
  const db = conn.db;
  try {
    db.exec("BEGIN IMMEDIATE");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      db.exec(
        "CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT OR IGNORE INTO guard VALUES(1); PRAGMA user_version=1; COMMIT",
      );
      db.exec("BEGIN IMMEDIATE");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

void test("interop: new acquireLockDb (DELETE) and tryLockDb interoperate with an older WAL engine", (t) => {
  const root = mkdtempSync(join(tmpdir(), "locks-interop-old-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockPath = join(root, "legacy-wal.lock.sqlite");
  writeFileSync(lockPath, "", { mode: 0o600 });

  // Older engine initializes and holds lock in WAL mode.
  const oldDb = oldAcquireWal(lockPath);
  try {
    assert.equal(oldDb.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.equal(tryLockDb(lockPath), undefined);
    assert.throws(
      () =>
        acquireLockDb(lockPath, {
          limit: deadline({ timeout: 5000, min: 5, max: 20 }),
          election: true,
        }),
      busy,
    );
  } finally {
    oldDb.close();
  }

  // After older engine releases, new acquireLockDb migrates the lock file to DELETE and preserves guard.
  const migrated = acquireLockDb(lockPath, {
    limit: deadline({ timeout: 5000, min: 5, max: 20 }),
    election: true,
  });
  assert.equal(migrated.journalMode, "delete");
  assert.equal(migrated.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  assert.equal(migrated.db.prepare("PRAGMA user_version").get()?.user_version, 1);
  // Older engine cannot acquire while new engine holds the migrated DELETE lock.
  assert.throws(() => oldAcquireWal(lockPath), busy);
  migrated.release();

  // Older engine can still re-open and acquire after new engine releases.
  const oldAgain = oldAcquireWal(lockPath);
  try {
    assert.equal(oldAgain.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.deepEqual(
      oldAgain
        .prepare("SELECT id FROM guard")
        .all()
        .map((r) => r.id),
      [1],
    );
  } finally {
    oldAgain.close();
  }
});
