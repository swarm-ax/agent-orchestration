import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { acquireLockDb, busy, deadline } from "./locks.ts";

void test("acquireLockDb enforces busy_timeout=0, mode 0600, idempotent release, and non-blocking contention", (t) => {
  const root = mkdtempSync(join(tmpdir(), "locks-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockPath = join(root, "item.lock.sqlite");

  const previousUmask = process.umask(0o022);
  t.after(() => process.umask(previousUmask));

  const first = acquireLockDb(lockPath, { journalMode: "delete" });
  t.after(() => first.release());
  assert.equal(first.journalMode, "delete");
  assert.equal(first.db.prepare("PRAGMA busy_timeout").get()?.timeout, 0);
  assert.equal(first.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  assert.equal(first.db.prepare("PRAGMA synchronous").get()?.synchronous, 0);
  assert.equal(first.db.prepare("PRAGMA user_version").get()?.user_version, 1);
  assert.equal(lstatSync(lockPath).mode & 0o077, 0);

  let nonBlockingError: unknown;
  try {
    acquireLockDb(lockPath, { journalMode: "delete" });
    assert.fail("Expected contention error");
  } catch (error) {
    nonBlockingError = error;
  }
  assert.equal(busy(nonBlockingError), true);

  assert.throws(
    () =>
      acquireLockDb(lockPath, {
        journalMode: "delete",
        limit: deadline({ timeout: 50, min: 5, max: 10 }),
      }),
    (error: unknown) =>
      busy(error) || (error instanceof Error && error.message === "Index timeout"),
  );

  first.release();
  first.release();

  const second = acquireLockDb(lockPath, {
    journalMode: "delete",
    limit: deadline({ timeout: 500, min: 5, max: 10 }),
  });
  second.release();
});

void test("acquireLockDb rejects symlinks on lock path and sidecars", (t) => {
  const root = mkdtempSync(join(tmpdir(), "locks-sym-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "target");
  writeFileSync(target, "", { mode: 0o600 });

  const symLock = join(root, "sym.lock.sqlite");
  symlinkSync(target, symLock);
  assert.throws(() => acquireLockDb(symLock, { journalMode: "delete" }), {
    message: "Unsafe cache entry",
  });

  const sidecarLock = join(root, "sidecar.lock.sqlite");
  symlinkSync(target, sidecarLock + "-journal");
  assert.throws(() => acquireLockDb(sidecarLock, { journalMode: "delete" }), {
    message: "Unsafe cache entry",
  });
});

void test("acquireLockDb releases lock on thrown callback and shares DELETE lock with Python sqlite3", (t) => {
  const root = mkdtempSync(join(tmpdir(), "locks-py-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockPath = join(root, "shared.lock.sqlite");

  const boom = new Error("boom");
  assert.throws(
    () => {
      const handle = acquireLockDb(lockPath, { journalMode: "delete" });
      try {
        throw boom;
      } finally {
        handle.release();
      }
    },
    (error) => error === boom,
  );

  const holder = acquireLockDb(lockPath, { journalMode: "delete" });
  try {
    const pyWhileLocked = spawnSync(
      "python3",
      [
        "-c",
        `import sqlite3, sys
c = sqlite3.connect(sys.argv[1], timeout=0, isolation_level=None)
c.execute("PRAGMA busy_timeout=0")
c.execute("PRAGMA synchronous=OFF")
c.execute("PRAGMA journal_mode=DELETE")
try:
    c.execute("BEGIN IMMEDIATE")
    print("ACQUIRED")
except sqlite3.OperationalError as e:
    print("BUSY:" + str(e))
c.close()`,
        lockPath,
      ],
      { encoding: "utf8" },
    );
    assert.equal(pyWhileLocked.status, 0, pyWhileLocked.stderr);
    assert.ok(pyWhileLocked.stdout.trim().startsWith("BUSY:"), pyWhileLocked.stdout);
  } finally {
    holder.release();
  }

  const pyAfterRelease = spawnSync(
    "python3",
    [
      "-c",
      `import sqlite3, sys
c = sqlite3.connect(sys.argv[1], timeout=0, isolation_level=None)
c.execute("PRAGMA busy_timeout=0")
c.execute("PRAGMA synchronous=OFF")
c.execute("PRAGMA journal_mode=DELETE")
c.execute("BEGIN IMMEDIATE")
print(c.execute("SELECT id FROM guard").fetchall())
c.execute("COMMIT")
c.close()`,
      lockPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(pyAfterRelease.status, 0, pyAfterRelease.stderr);
  assert.equal(pyAfterRelease.stdout.trim(), "[(1,)]");
});
