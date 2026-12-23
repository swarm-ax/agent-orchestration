// Q21 against Python: where the landing locks live. SQLite opens at most 504 bytes of a lock's real
// path (512 less `-journal`), so a longer one moves to the nearest ancestor where it fits; Python
// and the port pick the same file, whichever way a symlink on the path shortens or lengthens it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { holdLockDb } from "../../shared/lock-db.ts";
import { attemptPath, nodeStateFiles, pySplit, queueLockPath, targetLockPath } from "./entry.ts";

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

void test("Python and the port put each landing lock in the same place, over long paths and symlinks", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lock-paths-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  let long = root;
  while (Buffer.byteLength(long) <= 520) long = join(long, "d".repeat(60));
  mkdirSync(long, { recursive: true });
  symlinkSync(long, join(root, "short")); // a short path to a long real one
  symlinkSync(root, join(long, "up")); // a long path to a short real one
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
