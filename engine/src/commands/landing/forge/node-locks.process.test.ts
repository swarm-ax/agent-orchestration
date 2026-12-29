// The production landing locks against Python's `bounded_file_lock` (#617 B6g2b): each runtime waits
// for the other's holder, and an unusable file gives both runtimes the same text.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { beforeEffects, rehearse } from "../../../slice-router/wrote.ts";
import { Defer } from "../../review/report-text.ts";
import { nodeLocks, peekFileLocked, PyOSError, useFileLock } from "./entry.ts";
import { flock, holdFile } from "./file-lock.ts";

const SCRIPTS = join(import.meta.dirname, "../../../../../skills/agent-orchestration/scripts");
const ORACLE = String.raw`
import json, sys, time
sys.path.insert(0, sys.argv[1])
import orch
core = orch._review_outcome.args[0]
base = orch._sibling_module("orch_landing_base")
op, path = sys.argv[2], sys.argv[3]
def take(deadline):
    try:
        with base.bounded_file_lock(core, path, deadline):
            if op == "hold":
                print("held", flush=True)
                sys.stdin.read()
            return "held"
    except Exception as exc:
        return type(exc).__name__ + ": " + str(exc)
print(json.dumps(take(None if op == "hold" else time.monotonic() + 0.2)))
`;
const env = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  PYTHONIOENCODING: "utf-8",
  AO_NO_DAEMON: "1",
};
const python = (op: string, path: string): string => {
  const run = spawnSync("python3", ["-I", "-c", ORACLE, SCRIPTS, op, path], {
    env,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
  return JSON.parse(run.stdout) as string;
};
const clock = { monotonic: () => 0, sleep: () => assert.fail("no wait expected") };
const mkfifo = (path: string): void => {
  const run = spawnSync("mkfifo", ["-m", "600", path], { env, encoding: "utf8" });
  assert.equal(run.status, 0, String(run.error ?? run.stderr));
};

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(resolve(tmpdir()), "node-locks-process-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

void test("Python waits for the engine's holder, and the engine for Python's", async (t) => {
  const path = join(scratch(t), "land.abc.lock.sqlite");
  const locks = nodeLocks(clock);
  const inside = locks.tryLock(path, () => python("try", path));
  assert.deepEqual(inside, {
    value: "TimeoutError: wait-checks budget expired while waiting for lock",
  });
  assert.equal(python("try", path), "held");
  const holder = spawn("python3", ["-I", "-c", ORACLE, SCRIPTS, "hold", path], { env });
  const exited = new Promise((done) => holder.on("exit", done));
  await new Promise<void>((done) => {
    holder.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().startsWith("held")) done();
    });
  });
  assert.equal(
    locks.tryLock(path, () => "ran"),
    undefined,
  );
  holder.stdin.end();
  await exited;
  assert.deepEqual(
    locks.tryLock(path, () => "ran"),
    { value: "ran" },
  );
});

void test("an unusable lock file reads as Python reads it", (t) => {
  const root = scratch(t);
  const locks = nodeLocks(clock);
  const setups: [string, () => void][] = [
    ["mode.lock.sqlite", () => chmodSync(join(root, "mode.lock.sqlite"), 0o640)],
    ["dir.lock.sqlite", () => mkdirSync(join(root, "dir.lock.sqlite"))],
    ["missing/x.lock.sqlite", () => undefined],
    ["link.lock.sqlite", () => symlinkSync("elsewhere", join(root, "link.lock.sqlite"))],
    ["hard.lock.sqlite", () => linkSync(join(root, "hard.lock.sqlite"), join(root, "hard-2"))],
    ["wal.lock.sqlite", () => mkdirSync(join(root, "wal.lock.sqlite-wal"))],
    // A 0600 FIFO of ours is still not a regular file (`stat.S_ISREG`).
    ["fifo.lock.sqlite", () => mkfifo(join(root, "fifo.lock.sqlite-shm"))],
  ];
  for (const name of [
    "mode.lock.sqlite",
    "hard.lock.sqlite",
    "wal.lock.sqlite",
    "fifo.lock.sqlite",
  ])
    locks.tryLock(join(root, name), () => undefined);
  for (const [name, setup] of setups) {
    setup();
    const path = join(root, name);
    let actual = "held";
    try {
      locks.tryLock(path, () => undefined);
    } catch (error) {
      actual = `${(error as Error).constructor.name}: ${(error as Error).message}`;
    }
    assert.equal(actual, python("try", path), name);
  }
});

void test("a lock that is no lock database is the flock that Python takes on the same file", (t) => {
  // capability: the host has no /usr/bin/flock, so Python takes this lock
  if (!existsSync(flock)) return t.skip("the host has no /usr/bin/flock");
  const root = scratch(t);
  const path = join(root, "land.x.lock");
  const locks = nodeLocks(clock);
  // The compiled engine has no such lock.
  assert.throws(() => locks.lock(path, () => 1), Defer);
  useFileLock(holdFile);
  t.after(() => useFileLock(undefined));
  // A caller that only reads makes no file, and asks for a folder where Python could make it.
  assert.equal(
    peekFileLocked(path, () => "read"),
    "read",
  );
  assert.deepEqual(readdirSync(root), []);
  assert.throws(() => peekFileLocked(join(root, "none/x.lock"), () => 1), PyOSError);
  const busy = "TimeoutError: wait-checks budget expired while waiting for lock";
  assert.equal(
    locks.lock(path, () => python("try", path)),
    busy,
  );
  // Asked from Python: a lock that was not released would make this process wait for itself.
  assert.equal(python("try", path), "held");
  // The file is there now, so a reader takes it too.
  assert.equal(
    peekFileLocked(path, () => python("try", path)),
    busy,
  );
  assert.equal(python("try", path), "held");
  assert.throws(() => locks.lock(join(root, "none/x.lock"), () => 1), PyOSError);
  assert.throws(() => locks.tryLock(path, () => 1), Defer);
  // Ahead of admission no lock file is made.
  const other = join(root, "other.lock");
  assert.equal(
    rehearse(() => peekFileLocked(other, () => "read")),
    "read",
  );
  // What may take no lock stops there.
  assert.equal(
    beforeEffects(() => locks.lock(other, () => "ran")),
    undefined,
  );
  assert.ok(!existsSync(other));
});

void test("a lock file replaced while this process waits is locked again", async (t) => {
  // capability: the host has no /usr/bin/flock, so Python takes this lock
  if (!existsSync(flock)) return t.skip("the host has no /usr/bin/flock");
  const root = scratch(t);
  const [path, log] = [join(root, "x.lock"), join(root, "log")];
  // The first holder replaces the file, whose new inode a second one holds after the first is gone.
  const second = `flock -x x.lock sh -c 'sleep 1; echo done > log' &`;
  const script = `echo ready; sleep 0.7; rm x.lock; ${second} sleep 0.3`;
  const first = spawn("flock", ["-o", "-x", "x.lock", "sh", "-c", script], { cwd: root, env });
  t.after(() => first.kill());
  await new Promise((ready) => first.stdout.once("data", ready));
  const release = holdFile(path, true);
  assert.equal(readFileSync(log, "utf8"), "done\n");
  release();
});
