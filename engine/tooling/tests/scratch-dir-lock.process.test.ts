import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  PROCESS_HANG_TIMEOUT_MS,
  default as childProcess,
  spawnSync,
  type SpawnOptions,
} from "../process-timeout.fixture.ts";
import { withScratchDir } from "../scratch-dir.ts";
import { scratchRoot } from "../scratch-root.ts";

const limit = { timeout: PROCESS_HANG_TIMEOUT_MS };
const shared = scratchRoot();

/** The shells of this process that wait to remove a scratch folder. */
function shells(): number[] {
  const args = ["-P", String(process.pid), "-f", "read -r line"];
  const { status, stdout, stderr } = spawnSync("pgrep", args);
  assert.ok(status === 0 || status === 1, String(stderr));
  return String(stdout).split("\n").filter(Boolean).map(Number);
}

const watchers = () => shells().length;

/** A private root; returns the names in this user's folder. The test runner gives this file its own process. */
function useRoot(t: TestContext): () => string[] {
  const root = mkdtempSync(join(shared, "scratch-lock-"));
  t.after(() => rmSync(root, { recursive: true }));
  Object.assign(process.env, { AO_TEST_TMPDIR: root, AO_SCRATCH_MANAGED_DIR: "" });
  return () => readdirSync(join(root, `ao-scratch-${String(process.getuid?.())}`));
}

/** Every owner lock ends in `failure`. A retry that never gives up ends too, or it would fill the host. */
function failLocks(t: TestContext, failure: Error): { count: number; most: number } {
  const exec = Reflect.get<DatabaseSync, "exec">(DatabaseSync.prototype, "exec");
  const locks = { count: -1, most: 0 };
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    locks.count += 1;
    if (locks.count === 0) return exec.call(this, sql); // The pruner's lock.
    if (locks.count <= 5) locks.most = Math.max(locks.most, watchers()); // Slow on a full host.
    if (locks.count === 200) process.kill(process.pid, "SIGKILL");
    throw failure;
  });
  return locks;
}

await test("node: a failed lock leaves neither a folder nor a shell", limit, async (t) => {
  const names = useRoot(t);
  const locks = failLocks(t, new Error("disk I/O error"));
  const work = withScratchDir("t-", 0, () => assert.fail("the work must not run"));
  await assert.rejects(work, /disk I\/O error/u);
  assert.deepEqual(locks, { count: 1, most: 1 });
  assert.deepEqual(names(), [".prune.lock.sqlite"]);
  assert.equal(watchers(), 0);
});

await test("node: locks that stay busy end in an error, one shell at a time", limit, async (t) => {
  const names = useRoot(t);
  const locks = failLocks(t, Object.assign(new Error("database is locked"), { errcode: 5 }));
  const work = withScratchDir("t-", 0, () => assert.fail("the work must not run"));
  await assert.rejects(work, /another process took 50 new folders in a row; set AO_TEST_TMPDIR/u);
  assert.deepEqual(locks, { count: 50, most: 1 });
  assert.deepEqual(names(), [".prune.lock.sqlite"]);
  assert.equal(watchers(), 0);
});

await test("node: folders in sequence keep one shell at a time", limit, async (t) => {
  const names = useRoot(t);
  const seen: number[] = [];
  const files = readdirSync("/dev/fd").length;
  // Work without real waits gives the event loop no turn of its own.
  for (let i = 0; i < 20; i++) await withScratchDir("t-", 0, () => seen.push(watchers()));
  assert.deepEqual(new Set(seen), new Set([1]));
  assert.equal(watchers(), 0);
  assert.ok(readdirSync("/dev/fd").length < files + 10, "every lock file is closed");
  assert.deepEqual(names(), [".prune.lock.sqlite"]);
});

await test("node: a shell that cannot start does not block the work", limit, async (t) => {
  const names = useRoot(t);
  const { spawn } = childProcess;
  const fail = (_: string, args: string[], options: SpawnOptions) =>
    spawn("/missing/sh", args, options);
  const spawned = t.mock.method(childProcess, "spawn", fail);
  syncBuiltinESMExports();
  t.after(() => {
    spawned.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(await withScratchDir("t-", 0, () => names().length), 2);
  assert.equal(spawned.mock.callCount(), 1);
  assert.deepEqual(names(), [".prune.lock.sqlite"]);
});

await test("node: a shell does not keep a process alive", limit, (t) => {
  const names = useRoot(t);
  const url = JSON.stringify(new URL("../scratch-dir.ts", import.meta.url).href);
  const end = (work: string) => {
    const code = `import { withScratchDir } from ${url}; await withScratchDir("t-", 0, ${work});`;
    const args = ["--input-type=module", "--eval", code];
    return spawnSync(process.execPath, args, { timeout: 9_000 }).status; // timeout-contract: the shell must not keep Node alive until the 10 s watcher limit
  };
  // 13 is Node's code for a promise that nothing can settle.
  assert.equal(end("() => new Promise(() => undefined)"), 13);
  assert.equal(end("() => undefined"), 0, "the limit for the shell must not delay the end");
  assert.ok(names().includes(".prune.lock.sqlite"));
});

await test("node: a shell that stops is killed after 10 s", limit, async (t) => {
  const names = useRoot(t);
  t.after(() => shells().forEach((pid) => process.kill(pid, "SIGKILL")));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let ended = false;
  const work = withScratchDir("t-", 0, () => shells().map((pid) => process.kill(pid, "SIGSTOP")));
  const done = work.then((sent) => {
    ended = true;
    return sent;
  });
  const turn = async () => {
    spawnSync("sleep", ["0.2"]);
    for (let i = 0; i < 5; i++) await setImmediate();
  };
  await turn();
  t.mock.timers.tick(9_999);
  await turn();
  assert.deepEqual([ended, watchers(), names()], [false, 1, [".prune.lock.sqlite"]]);
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual([ended, watchers()], [true, 0]);
  assert.deepEqual(await done, [true]);
});

await test("node: a lock that cannot close leaves no shell", limit, async (t) => {
  const names = useRoot(t);
  const close = Reflect.get<DatabaseSync, "close">(DatabaseSync.prototype, "close");
  let closed = 0;
  t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    close.call(this);
    closed += 1;
    if (closed === 2) throw new Error("close failed"); // The pruner's lock is the first.
  });
  await assert.rejects(
    withScratchDir("t-", 0, () => undefined),
    /close failed/u,
  );
  assert.deepEqual([watchers(), names()], [0, [".prune.lock.sqlite"]]);
});

const root = process.getuid?.() === 0 && "root can remove everything";
await test("node: a folder that stays is an error", { ...limit, skip: root }, async (t) => {
  const names = useRoot(t);
  const user = join(
    String(process.env["AO_TEST_TMPDIR"]),
    `ao-scratch-${String(process.getuid?.())}`,
  );
  try {
    const keep = () => chmodSync(user, 0o500);
    await assert.rejects(withScratchDir("t-", 0, keep), /t-\w+ could not be removed/u);
    assert.deepEqual([watchers(), names().length], [0, 2]);
    const work = withScratchDir("t-", 0, () => {
      keep();
      throw new Error("work failed");
    });
    await assert.rejects(work, /work failed/u);
    assert.deepEqual([watchers(), names().length], [0, 3]);
    t.mock.method(DatabaseSync.prototype, "exec", () => {
      keep();
      throw new Error("disk I/O error");
    });
    await assert.rejects(withScratchDir("t-", 0, keep), /disk I\/O error/u);
    assert.deepEqual([watchers(), names().length], [0, 4]);
  } finally {
    chmodSync(user, 0o700);
  }
});
