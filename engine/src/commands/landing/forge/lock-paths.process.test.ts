// Q21 against Python: where the landing and reviews locks live. SQLite opens at most 504 bytes of a lock's real
// path (512 less `-journal`), so a longer one moves to the nearest ancestor where it fits; Python
// and the port pick the same file, whichever way a symlink on the path shortens or lengthens it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { holdLockDb } from "../../shared/lock-db.ts";
import {
  attemptPath,
  nodeStateFiles,
  pySplit,
  queueLockPath,
  reviewsLockPath,
  targetLockPath,
} from "./entry.ts";

const scripts = new URL("../../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
const TARGET = "github.com/o/r#12";
const RANGE = { target: TARGET, base_ref: "main", head: "a".repeat(40) };
const PYTHON = `import json, sys
sys.path.insert(0, sys.argv[1])
import orch_ledger, orch_landing_base as base, orch_landing_queue_receipt as queue
from types import SimpleNamespace
for ledger, receipt in zip(sys.argv[2::2], sys.argv[3::2]):
    for path in (base.target_lock_path(ledger, ${JSON.stringify(TARGET)}),
                 base.queue_lock_path(queue._attempt_path(SimpleNamespace(receipt=receipt), ${JSON.stringify(RANGE)}))):
        with orch_ledger._sqlite_lock(path):
            print(path)`;

/** A real temporary root and a directory over 520 bytes, with `root/short` and `long/up` linking each to the other. */
function tree(t: TestContext): { root: string; long: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lock-paths-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  let long = root;
  while (Buffer.byteLength(long) <= 520) long = join(long, "d".repeat(60));
  mkdirSync(long, { recursive: true });
  symlinkSync(long, join(root, "short")); // a short path to a long real one
  symlinkSync(root, join(long, "up")); // a long path to a short real one
  return { root, long };
}

void test("Python and the port put each landing lock in the same place, over long paths and symlinks", (t) => {
  const { root, long } = tree(t);
  let edge = root; // 417 bytes: its target lock (an 81-byte name) fits, its queue lock (87) does not
  while (417 - Buffer.byteLength(edge) > 62) edge = join(edge, "e".repeat(60));
  edge = join(edge, "e".repeat(417 - Buffer.byteLength(edge) - 1));
  mkdirSync(edge, { recursive: true });
  const dirs = [root, long, join(root, "short"), join(long, "up"), edge];
  for (const dir of dirs) writeFileSync(join(dir, "r.json"), "{}\n");
  const pairs = dirs.flatMap((dir) => [join(dir, "ledger.jsonl"), join(dir, "r.json")]);
  const run = spawnSync("python3", ["-B", "-c", PYTHON, scripts, ...pairs], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const files = nodeStateFiles(root);
  const current = new Map(Object.entries(RANGE));
  const port = dirs.flatMap((dir) => [
    targetLockPath(files, join(dir, "ledger.jsonl"), TARGET),
    queueLockPath(attemptPath(files, join(dir, "r.json"), current, process.env)),
  ]);
  assert.deepEqual(port, run.stdout.trimEnd().split("\n"));
  for (const lock of port) {
    assert.ok(Buffer.byteLength(lock) <= 504, lock);
    holdLockDb(lock).release();
  }
  const [
    ,
    ,
    longTarget,
    longQueue,
    shortTarget,
    shortQueue,
    upTarget,
    upQueue,
    edgeTarget,
    edgeQueue,
  ] = port;
  assert.equal(pySplit(edgeTarget ?? "")[0], edge);
  assert.ok(edge.startsWith(`${pySplit(edgeQueue ?? "")[0]}/`), edgeQueue);
  for (const lock of [longTarget, longQueue, shortTarget, shortQueue])
    assert.ok(long.startsWith(`${pySplit(lock ?? "")[0]}/`), lock);
  assert.deepEqual(
    [upTarget, upQueue].map((lock) => pySplit(lock ?? "")[0]),
    [root, root],
  );
});

const REVIEWS = `import sys
sys.path.insert(0, sys.argv[1])
import orch_ledger, orch_landing_base as base
for ledger in sys.argv[2:]:
    path = base.reviews_lock_path(ledger)
    with orch_ledger._sqlite_lock(path):
        print(path)`;

void test("Python and the port name the same reviews lock, over long names, long paths and symlinks", (t) => {
  const { root, long } = tree(t);
  const ledgers = [
    join(root, "ledger.jsonl"),
    join(root, "l".repeat(228)), // its lock's `-journal` would pass 255 bytes
    join(long, "ledger.jsonl"),
    join(root, "short", "ledger.jsonl"),
    join(long, "up", "ledger.jsonl"),
  ];
  const run = spawnSync("python3", ["-B", "-c", REVIEWS, scripts, ...ledgers], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const files = nodeStateFiles(root);
  const port = ledgers.map((ledger) => reviewsLockPath(files.realpath(ledger)));
  assert.deepEqual(port, run.stdout.trimEnd().split("\n"));
  for (const lock of port) {
    assert.ok(Buffer.byteLength(lock) <= 504, lock);
    holdLockDb(lock).release();
  }
  const [plain, named, deep, short, up] = port;
  assert.equal(plain, `${root}/ledger.jsonl.reviews.lock.sqlite`);
  assert.equal(pySplit(named ?? "")[0], root);
  assert.ok(long.startsWith(`${pySplit(deep ?? "")[0]}/`), deep);
  assert.deepEqual([short, up], [deep, plain]);
});

const LIMIT = 504;

function deepDir(base: string, over: number, part = "d".repeat(60)): string {
  let dir = base;
  while (Buffer.byteLength(dir) <= over) dir = join(dir, part);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function exactDir(base: string, length: number): string {
  let dir = base;
  while (length - Buffer.byteLength(dir) > 62) dir = join(dir, "d".repeat(60));
  dir = join(dir, "e".repeat(length - Buffer.byteLength(dir) - 1));
  mkdirSync(dir, { recursive: true });
  return dir;
}

void test("long receipt names, exact 504/505 boundaries, and sibling deep attempts stay lockable without colliding", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lock-paths-sibling-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const assertLockable = (lock: string) => {
    assert.ok(Buffer.byteLength(lock) <= LIMIT, lock);
    holdLockDb(lock).release();
  };

  // A 175-char receipt name stays hashed beside root and opens cleanly in SQLite.
  const longReceiptAttempt = join(root, `${"r".repeat(175)}.queue-${"0".repeat(64)}`);
  const longReceiptLock = queueLockPath(longReceiptAttempt);
  const digest = createHash("sha256").update(longReceiptAttempt, "utf8").digest("hex");
  assert.equal(longReceiptLock, join(root, `land-queue.${digest}.lock.sqlite`));
  assertLockable(longReceiptLock);

  // Exact 504-byte queue lock stays beside receipt; 505-byte moves up; both open in SQLite.
  const nameLen = Buffer.byteLength(pySplit(queueLockPath(join(root, "r")))[1]);
  for (const [size, beside] of [
    [LIMIT, true],
    [LIMIT + 1, false],
  ] as const) {
    const dir = exactDir(join(root, String(size)), size - 1 - nameLen);
    const lock = queueLockPath(join(dir, `r.json.queue-${"0".repeat(64)}`));
    assert.equal(pySplit(lock)[0] === dir, beside, lock);
    assertLockable(lock);
  }

  // Two sibling deep attempts share the nearest ancestor that fits and never collide with target lock.
  const shared = deepDir(root, LIMIT - 61 - 88);
  const first = join(shared, "a".repeat(60), "a".repeat(60));
  const second = join(shared, "b".repeat(60), "b".repeat(60));
  mkdirSync(first, { recursive: true });
  mkdirSync(second, { recursive: true });
  const attempts = [first, second].map((dir) => join(dir, `receipt.json.queue-${"0".repeat(64)}`));
  const locks = attempts.map((attempt) => queueLockPath(attempt));
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i] ?? "";
    const lock = locks[i] ?? "";
    const dir = pySplit(lock)[0];
    assert.ok(attempt.startsWith(`${dir}/`), lock);
    const child = attempt.slice(0, attempt.indexOf("/", dir.length + 1));
    assert.ok(Buffer.byteLength(join(child, pySplit(lock)[1])) > LIMIT, lock);
    assertLockable(lock);
  }
  assert.deepEqual(
    locks.map((lock) => pySplit(lock)[0]),
    [shared, shared],
  );
  const target = targetLockPath(
    nodeStateFiles(root),
    join(shared, "ledger.jsonl"),
    "forge.example/team/example#7",
  );
  assert.equal(new Set([...locks, target]).size, 3);
});
