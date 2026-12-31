// The production landing locks (#617 B6g2b): the `.lock.sqlite` files Python's `_sqlite_lock` takes,
// through the engine's lock database, with Python's creation checks and its unusable-lock text.
import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { tryLockDb } from "../../shared/lock-db.ts";
import { LandingLockUnusable, nodeLocks } from "./entry.ts";

const FIX = "make it a regular 0600 file you own in a writable directory, then retry";

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(resolve(tmpdir()), "node-locks-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const clock = (sleep: (seconds: number) => void = () => assert.fail("no wait expected")) => ({
  monotonic: () => 0,
  sleep,
});

void test("tryLock runs the work once the lock is free and is undefined while another holds it", (t) => {
  const root = scratch(t);
  const path = join(root, "land.x.lock.sqlite");
  const locks = nodeLocks(clock());
  assert.deepEqual(
    locks.tryLock(path, () => 7),
    { value: 7 },
  );
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const held = tryLockDb(path);
  assert.ok(held !== undefined);
  try {
    assert.equal(
      locks.tryLock(path, () => assert.fail("held elsewhere")),
      undefined,
    );
  } finally {
    held.release();
  }
  assert.deepEqual(
    locks.tryLock(path, () => "again"),
    { value: "again" },
  );
  // The work's own throw goes through, and the lock is free after it.
  assert.throws(
    () =>
      locks.tryLock(path, () => {
        throw new RangeError("work");
      }),
    RangeError,
  );
  assert.deepEqual(
    locks.tryLock(path, () => 1),
    { value: 1 },
  );
  // Creating a lock file leaves no descriptor open.
  const open = () => readdirSync("/dev/fd").length;
  const before = open();
  for (const name of ["a", "b", "c"])
    locks.tryLock(join(root, `${name}.lock.sqlite`), () => undefined);
  assert.equal(open(), before);
});

void test("lock backs off from 5 to 50 ms with jitter, without limit, until the holder lets go", (t) => {
  const path = join(scratch(t), "land.y.lock.sqlite");
  let held = tryLockDb(path);
  const waits: number[] = [];
  const locks = nodeLocks(
    clock((seconds) => {
      waits.push(seconds);
      if (waits.length === 40) {
        held?.release();
        held = undefined;
      }
    }),
  );
  let runs = 0;
  assert.equal(
    locks.lock(path, () => {
      runs += 1;
      return "ran";
    }),
    "ran",
  );
  assert.deepEqual([waits.length, runs], [40, 1]);
  const steps = waits.map((seconds, at) => (seconds * 1000) / ([5, 10, 20, 40][at] ?? 50));
  assert.ok(
    steps.every((ratio) => ratio >= 0.7499 && ratio <= 1.2501),
    JSON.stringify(waits),
  );
  assert.ok(new Set(steps.map((ratio) => ratio.toFixed(6))).size > 1, "no jitter");
});

void test("an unusable lock file is LandingLockUnusable with Python's reason", (t) => {
  const root = scratch(t);
  const rows: [string, () => void, string][] = [
    ["mode.lock.sqlite", () => undefined, "unsafe lock database"],
    ["dir.lock.sqlite", () => mkdirSync(join(root, "dir.lock.sqlite")), "unsafe lock database"],
    ["missing/x.lock.sqlite", () => undefined, "No such file or directory"],
    [
      "link.lock.sqlite",
      () => symlinkSync("elsewhere", join(root, "link.lock.sqlite")),
      "unsafe lock database",
    ],
    ["hard.lock.sqlite", () => undefined, "unsafe lock database"],
    ["journal.lock.sqlite", () => undefined, "unsafe lock database"],
  ];
  const locks = nodeLocks(clock());
  locks.tryLock(join(root, "mode.lock.sqlite"), () => undefined);
  chmodSync(join(root, "mode.lock.sqlite"), 0o644);
  locks.tryLock(join(root, "hard.lock.sqlite"), () => undefined);
  linkSync(join(root, "hard.lock.sqlite"), join(root, "hard-2"));
  locks.tryLock(join(root, "journal.lock.sqlite"), () => undefined);
  mkdirSync(join(root, "journal.lock.sqlite-journal"));
  for (const [name, setup, reason] of rows) {
    setup();
    const path = join(root, name);
    for (const take of [() => locks.tryLock(path, () => 1), () => locks.lock(path, () => 1)])
      assert.throws(take, (error: unknown) => {
        assert.ok(error instanceof LandingLockUnusable, name);
        assert.equal(error.message, `landing lock ${path} is unusable (${reason}); ${FIX}`);
        return true;
      });
  }
});

void test("the checks are Python's: a 0700 file passes, the SHM file counts, and errnos", (t) => {
  const root = scratch(t);
  const locks = nodeLocks(clock());
  // `mode & 0o677 == 0o600`: the owner's execute bit is not checked.
  const exec = join(root, "exec.lock.sqlite");
  locks.tryLock(exec, () => undefined);
  chmodSync(exec, 0o700);
  assert.deepEqual(
    locks.tryLock(exec, () => 1),
    { value: 1 },
  );
  const shm = join(root, "shm.lock.sqlite");
  locks.tryLock(shm, () => undefined);
  mkdirSync(shm + "-shm");
  // SQLite cannot open a regular 0600 file that is not a database.
  const junk = join(root, "junk.lock.sqlite");
  writeFileSync(junk, "not a database, but long enough to have a header".repeat(4), {
    mode: 0o600,
  });
  writeFileSync(join(root, "file"), "");
  const rows: [string, string][] = [
    [shm, "unsafe lock database"],
    [junk, "lock database is unusable or busy"],
    [join(root, "file", "x.lock.sqlite"), "Not a directory"],
  ];
  if (process.getuid?.() !== 0) {
    mkdirSync(join(root, "ro"), 0o500);
    rows.push([join(root, "ro", "x.lock.sqlite"), "Permission denied"]);
  }
  for (const [path, reason] of rows)
    assert.throws(() => locks.tryLock(path, () => 1), {
      message: `landing lock ${path} is unusable (${reason}); ${FIX}`,
    });
  // Any other errno defers: Python names it with `os.strerror`.
  assert.throws(() => locks.tryLock(join(root, `${"n".repeat(300)}.lock.sqlite`), () => 1), Defer);
});

void test("a lock file another user owns is unsafe", (t) => {
  const path = join(scratch(t), "owned.lock.sqlite");
  const locks = nodeLocks(clock());
  locks.tryLock(path, () => undefined);
  const other = (process.getuid?.() ?? 0) + 1;
  t.mock.method(process as { getuid: () => number }, "getuid", () => other);
  assert.throws(() => locks.tryLock(path, () => 1), {
    message: `landing lock ${path} is unusable (unsafe lock database); ${FIX}`,
  });
});

void test("a lock that is not a lock database defers without a flock: Python takes it", (t) => {
  const root = scratch(t);
  const locks = nodeLocks(clock());
  for (const name of ["land.x.lock", "land.x.sqlite"]) {
    const path = join(root, name);
    assert.throws(() => locks.tryLock(path, () => 1), Defer, name);
    assert.throws(() => locks.lock(path, () => 1), Defer, name);
  }
});
