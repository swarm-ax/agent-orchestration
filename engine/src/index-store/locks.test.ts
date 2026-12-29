import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

import { tryLockDb } from "../commands/shared/lock-db.ts";
import { acquireLockDb, busy, deadline, locked } from "./locks.ts";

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
    limit: deadline({ timeout: 5_000, min: 5, max: 10 }),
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

const WORKER_SCRIPT = `
import { parentPort, workerData } from "node:worker_threads";
import { acquireLockDb, busy, deadline, locked } from "./src/index-store/locks.ts";
const { lockPath, mode, journalMode, barrier, stats } = workerData;
const view = new Int32Array(barrier);
Atomics.add(view, 0, 1);
Atomics.notify(view, 0);
while (Atomics.load(view, 1) === 0) {
  Atomics.wait(view, 1, 0, 50);
}
try {
  if (mode === "election") {
    const enter = (db) => {
      const counts = new Int32Array(stats);
      const active = Atomics.add(counts, 0, 1) + 1;
      for (;;) {
        const prev = Atomics.load(counts, 1);
        if (active <= prev || Atomics.compareExchange(counts, 1, prev, active) === prev) break;
      }
      db.prepare("SELECT id FROM guard").all();
      Atomics.sub(counts, 0, 1);
    };
    if (journalMode === undefined) {
      locked(lockPath, deadline({ timeout: 5000, min: 5, max: 20 }), () => {}, true);
    } else {
      const handle = acquireLockDb(lockPath, {
        limit: deadline({ timeout: 5000, min: 5, max: 20 }),
        journalMode,
        election: true,
      });
      try {
        enter(handle.db);
      } finally {
        handle.release();
      }
    }
    parentPort.postMessage("WON");
  } else {
    const handle = acquireLockDb(lockPath, {
      limit: deadline({ timeout: 5000, min: 1, max: 5 }),
      journalMode,
    });
    const bt = handle.db.prepare("PRAGMA busy_timeout").get()?.timeout;
    handle.release();
    parentPort.postMessage(bt === 0 ? "OK" : "BAD_TIMEOUT:" + bt);
  }
} catch (error) {
  parentPort.postMessage((busy(error) ? "BUSY:" : "ERR:") + String(error));
}
`;

async function runContenders(
  lockPath: string,
  contenders: number,
  mode: "election" | "delete-retry",
  journalMode: "delete" | "wal",
  stats?: SharedArrayBuffer,
): Promise<string[]> {
  const barrier = new SharedArrayBuffer(8);
  const view = new Int32Array(barrier);
  const promises = Array.from(
    { length: contenders },
    () =>
      new Promise<string>((resolve, reject) => {
        const w = new Worker(WORKER_SCRIPT, {
          eval: true,
          workerData: { lockPath, mode, journalMode, barrier, stats },
        });
        w.once("message", (msg: string) => resolve(msg));
        w.once("error", reject);
      }),
  );
  while (Atomics.load(view, 0) < contenders) {
    Atomics.wait(view, 0, Atomics.load(view, 0), 5);
  }
  Atomics.store(view, 1, 1);
  Atomics.notify(view, 1);
  return Promise.all(promises);
}

void test("case 1: DELETE election and tryLockDb succeed on 0-byte file with SHARED holder and keep journal 0600", (t) => {
  const root = mkdtempSync(join(tmpdir(), "locks-case1-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previousUmask = process.umask(0o022);
  t.after(() => process.umask(previousUmask));

  for (const kind of ["election", "tryLockDb"] as const) {
    const freshPath = join(root, `${kind}-fresh.lock.sqlite`);
    writeFileSync(freshPath, "", { mode: 0o600 });
    const reader = new DatabaseSync(freshPath);
    reader.exec("BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1");
    try {
      const winner =
        kind === "election"
          ? acquireLockDb(freshPath, {
              limit: deadline({ timeout: 5000, min: 5, max: 20 }),
              journalMode: "delete",
              election: true,
            })
          : tryLockDb(freshPath);
      assert.ok(winner !== undefined, `${kind} must win while reader holds SHARED`);
      assert.equal(winner.journalMode, "delete");
      assert.equal(winner.db.prepare("PRAGMA busy_timeout").get()?.timeout, 0);
      assert.equal(lstatSync(freshPath + "-journal").mode & 0o077, 0);

      const contender = new DatabaseSync(freshPath);
      try {
        contender.exec("PRAGMA busy_timeout=0");
        assert.throws(() => contender.exec("BEGIN IMMEDIATE"), busy);
      } finally {
        contender.close();
      }

      // Close reader before release so COMMIT persists guard and user_version=1.
      reader.exec("COMMIT");
      reader.close();
      winner.release();
    } catch (error) {
      reader.close();
      throw error;
    }

    const check = new DatabaseSync(freshPath);
    try {
      assert.equal(check.prepare("PRAGMA user_version").get()?.user_version, 1);
      assert.deepEqual(
        check
          .prepare("SELECT id FROM guard")
          .all()
          .map((r) => r.id),
        [1],
      );
    } finally {
      check.close();
    }
  }

  // If SHARED is still held when release() runs, release() must not throw and the next owner initializes guard.
  const stuckPath = join(root, "stuck-reader.lock.sqlite");
  writeFileSync(stuckPath, "", { mode: 0o600 });
  const reader = new DatabaseSync(stuckPath);
  reader.exec("BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1");
  try {
    const first = acquireLockDb(stuckPath, { journalMode: "delete", election: true });
    assert.doesNotThrow(() => first.release());
  } finally {
    reader.close();
  }
  const second = acquireLockDb(stuckPath, { journalMode: "delete", election: true });
  second.release();
  const verify = new DatabaseSync(stuckPath);
  try {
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

const HELD_WORKER = `
import { parentPort, workerData } from "node:worker_threads";
import { acquireLockDb, busy, deadline } from "./src/index-store/locks.ts";
const { lockPath, journalMode, signal } = workerData;
const view = new Int32Array(signal);
// view[0] = HELD, view[1] = RELEASE
while (Atomics.load(view, 0) === 0) Atomics.wait(view, 0, 0, 20);
try {
  acquireLockDb(lockPath, {
    limit: deadline({ timeout: 5000, min: 5, max: 20 }),
    journalMode,
    election: true,
  });
  parentPort.postMessage("WON");
} catch (error) {
  parentPort.postMessage((busy(error) ? "BUSY:" : "ERR:") + String(error));
} finally {
  Atomics.store(view, 1, 1);
  Atomics.notify(view, 1);
}
`;

void test("case 2: initLockGuard never drops the lock before release and rejects contenders while held", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "locks-case2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  for (const journalMode of ["delete", "wal"] as const) {
    const lockPath = join(root, `held-${journalMode}.lock.sqlite`);
    const signal = new SharedArrayBuffer(8);
    const view = new Int32Array(signal);
    const worker = new Worker(HELD_WORKER, {
      eval: true,
      workerData: { lockPath, journalMode, signal },
    });
    t.after(() => {
      Atomics.store(view, 0, 1);
      Atomics.notify(view, 0);
      return worker.terminate();
    });
    const contenderResult = new Promise<string>((resolve, reject) => {
      worker.once("message", (msg: string) => resolve(msg));
      worker.once("error", reject);
    });

    const first = acquireLockDb(lockPath, {
      limit: deadline({ timeout: 5000, min: 5, max: 20 }),
      journalMode,
      election: true,
    });
    t.after(() => first.release());
    assert.equal(first.journalMode, journalMode);
    assert.equal(first.db.isTransaction, true);

    // Uncommitted guard proves initLockGuard never called COMMIT before release().
    const reader = new DatabaseSync(lockPath);
    try {
      assert.equal(
        reader.prepare("PRAGMA user_version").get()?.user_version,
        0,
        `${journalMode}: guard was committed before release()`,
      );
    } finally {
      reader.close();
    }

    Atomics.store(view, 0, 1);
    Atomics.notify(view, 0);
    while (Atomics.load(view, 1) === 0) Atomics.wait(view, 1, 0, 20);
    const outcome = await contenderResult;
    assert.ok(outcome.startsWith("BUSY:"), `${journalMode}: expected BUSY, got ${outcome}`);

    first.release();

    // Sequential second winner after release() is valid.
    const second = acquireLockDb(lockPath, {
      limit: deadline({ timeout: 5000, min: 5, max: 20 }),
      journalMode,
      election: true,
    });
    second.release();

    const pyCheck = spawnSync(
      "python3",
      [
        "-c",
        `import sqlite3, sys
c = sqlite3.connect(sys.argv[1], timeout=0, isolation_level=None)
print(c.execute("PRAGMA user_version").fetchone()[0], c.execute("SELECT id FROM guard").fetchall())
c.close()`,
        lockPath,
      ],
      { encoding: "utf8" },
    );
    assert.equal(pyCheck.status, 0, pyCheck.stderr);
    assert.equal(pyCheck.stdout.trim(), "1 [(1,)]");
  }
});

for (const journalMode of ["delete", "wal"] as const) {
  void test(`F1: concurrent first election enforces mutual exclusion and elects at least one winner (${journalMode})`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `locks-f1-${journalMode}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const failures: string[] = [];
    for (let round = 0; round < 16; round++) {
      const lockPath = join(root, `round-${round}.lock.sqlite`);
      const stats = new SharedArrayBuffer(8);
      const statsView = new Int32Array(stats);
      const outcomes = await runContenders(lockPath, 4, "election", journalMode, stats);
      const winners = outcomes.filter((o) => o === "WON").length;
      const nonBusy = outcomes.filter((o) => o !== "WON" && !o.startsWith("BUSY:"));
      const maxConcurrent = Atomics.load(statsView, 1);
      if (maxConcurrent !== 1 || winners < 1 || nonBusy.length > 0) {
        failures.push(
          `round ${round}: maxConcurrent=${maxConcurrent} winners=${winners} outcomes=${JSON.stringify(outcomes)}`,
        );
      }
    }
    assert.deepEqual(failures, []);
  });
}

void test("F2: concurrent DELETE-mode acquireLockDb retries guard COMMIT within limit", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "locks-f2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const failures: string[] = [];
  for (let round = 0; round < 20; round++) {
    const lockPath = join(root, `del-${round}.lock.sqlite`);
    const outcomes = await runContenders(lockPath, 4, "delete-retry", "delete");
    for (const outcome of outcomes) {
      if (outcome !== "OK") failures.push(`round ${round}: ${outcome}`);
    }
  }
  assert.deepEqual(failures, []);
});

void test("acquireLockDb defaults to DELETE and keeps busy_timeout=0 after election open", (t) => {
  const root = mkdtempSync(join(tmpdir(), "locks-el-bt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockPath = join(root, "el.lock.sqlite");
  const handle = acquireLockDb(lockPath, {
    limit: deadline({ timeout: 5000, min: 5, max: 20 }),
    election: true,
  });
  t.after(() => handle.release());
  assert.equal(handle.journalMode, "delete");
  assert.equal(handle.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  assert.equal(handle.db.prepare("PRAGMA busy_timeout").get()?.timeout, 0);
  let blockedError: unknown;
  try {
    acquireLockDb(lockPath, {
      limit: deadline({ timeout: 5000, min: 5, max: 20 }),
      election: true,
    });
    assert.fail("expected election contention error");
  } catch (error) {
    blockedError = error;
  }
  assert.equal(busy(blockedError), true);
  // Default locked(..., true) also uses DELETE.
  const lockedPath = join(root, "locked-default.lock.sqlite");
  locked(lockedPath, deadline({ timeout: 5000, min: 5, max: 20 }), () => {}, true);
  const check = new DatabaseSync(lockedPath);
  try {
    assert.equal(check.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
    assert.equal(check.prepare("PRAGMA user_version").get()?.user_version, 1);
  } finally {
    check.close();
  }
});
