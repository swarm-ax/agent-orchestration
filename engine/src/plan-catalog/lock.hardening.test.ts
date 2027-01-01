import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { holdLockDb, tryLockDb } from "../commands/shared/lock-db.ts";
import { withPlanLock } from "./lock.ts";

const lockModule = new URL("./lock.ts", import.meta.url).href;
const sharedModule = new URL("../commands/shared/lock-db.ts", import.meta.url).href;
const openFds = (): number => readdirSync("/proc/self/fd").length;

function workspace(t: TestContext): { root: string; plan: string; lock: string } {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-lock-hardening-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plan = join(root, "plan.md");
  return { root, plan, lock: `${plan}.items.lock.sqlite` };
}

const unsafe: Record<string, (lock: string, root: string) => void> = {
  "a symlink to a regular file": (lock, root) => symlinkSync(join(root, "target.txt"), lock),
  "a broken symlink": (lock, root) => symlinkSync(join(root, "missing"), lock),
  "a symlink to a FIFO": (lock, root) => {
    execFileSync("mkfifo", [join(root, "named.pipe")]);
    symlinkSync(join(root, "named.pipe"), lock);
  },
  "a FIFO": (lock) => execFileSync("mkfifo", ["-m", "600", lock]),
  "a 0644 file": (lock) => {
    holdLockDb(lock).release();
    chmodSync(lock, 0o644);
  },
  "a 0400 file": (lock) => {
    holdLockDb(lock).release();
    chmodSync(lock, 0o400);
  },
  "a read-only journal": (lock) => {
    holdLockDb(lock).release();
    writeFileSync(lock + "-journal", "", { mode: 0o400 });
  },
};

for (const [name, prepare] of Object.entries(unsafe))
  void test(`rejects ${name} at once, without running the operation`, (t) => {
    const { root, plan, lock } = workspace(t);
    writeFileSync(join(root, "target.txt"), "untouched", { mode: 0o600 });
    prepare(lock, root);
    const code = `
      import { withPlanLock } from ${JSON.stringify(lockModule)};
      withPlanLock(process.argv[1], () => { console.log("ran"); });
    `;
    const run = spawnSync(process.execPath, ["--input-type=module", "--eval", code, plan], {
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(run.signal, null, "the refusal must not block");
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.ok(run.stderr.includes("action: retry when no other writer holds it"), run.stderr);
    assert.equal(readFileSync(join(root, "target.txt"), "utf8"), "untouched");
    assert.equal(existsSync(join(root, "missing")), false);
  });

void test("creates a private lock file under any umask and leaks no descriptor", (t) => {
  const { plan, lock } = workspace(t);
  const old = process.umask(0o022);
  const before = openFds();
  try {
    withPlanLock(plan, () => {
      assert.equal(tryLockDb(lock), undefined, "the lock is held");
    });
    assert.throws(() =>
      withPlanLock(plan, () => {
        throw new Error("operation failed");
      }),
    );
  } finally {
    process.umask(old);
  }
  assert.equal(statSync(lock).mode & 0o777, 0o600);
  assert.equal(openFds(), before);
  tryLockDb(lock)?.release();
});

void test("AO_PLAN_LOCK_FD of a killed parent takes the lock here", (t) => {
  const { plan, lock } = workspace(t);
  const code = `import { holdLockDb } from ${JSON.stringify(sharedModule)};
    holdLockDb(process.argv[1]).db.exec("PRAGMA user_version=1");
    process.kill(process.pid, "SIGKILL");`;
  const node = ["--input-type=module", "--eval"];
  assert.equal(spawnSync(process.execPath, [...node, code, lock]).signal, "SIGKILL");
  const fd = openSync(lock + "-journal", "r");
  t.after(() => closeSync(fd));
  const other = `import { tryLockDb } from ${JSON.stringify(sharedModule)};
    console.log(tryLockDb(process.argv[1]) === undefined ? "busy" : "free");`;
  const probe = (): string =>
    spawnSync(process.execPath, [...node, other, lock], { encoding: "utf8" }).stdout.trim();
  withPlanLock(plan, () => assert.equal(probe(), "busy"), { AO_PLAN_LOCK_FD: String(fd) });
  assert.equal(existsSync(lock + "-journal"), false, "the stale journal is gone");
  assert.equal(probe(), "free");
});

/** Runs the plan lock in a child whose descriptor 3 is `file`; a child that waits is stopped. */
function enter(plan: string, file: string, value: string): string {
  const code = `
    import { withPlanLock } from ${JSON.stringify(lockModule)};
    withPlanLock(process.argv[1], () => { console.log("entered"); });
  `;
  // The shell opens it: closing a descriptor of the lock here would drop this process's lock.
  const script = 'exec 3<"$1"; shift; exec "$@"';
  const node = [process.execPath, "--input-type=module", "--eval", code, plan];
  const run = spawnSync("sh", ["-c", script, "sh", file, ...node], {
    encoding: "utf8",
    timeout: 1000, // timeout-contract: expect the waiting child to be stopped
    env: { ...process.env, AO_PLAN_LOCK_FD: value },
  });
  return run.signal === "SIGTERM" ? "waited" : run.stdout.trim() + run.stderr;
}

void test("AO_PLAN_LOCK_FD of the lock file does not enter an unrelated holder's lock", (t) => {
  const { root, plan, lock } = workspace(t);
  writeFileSync(join(root, "other"), "");
  const held = holdLockDb(lock);
  try {
    assert.equal(enter(plan, lock, "3"), "waited", "holder that lends nothing");
    held.db.exec("PRAGMA user_version=1");
    assert.equal(enter(plan, lock, "3"), "waited", "holder that lends to another child");
    assert.equal(enter(plan, join(root, "other"), "3"), "waited", "another file");
  } finally {
    held.release();
  }
  assert.equal(enter(plan, lock, "3"), "entered");
});

void test("AO_PLAN_LOCK_FD must be a plain decimal descriptor", (t) => {
  const { plan, lock } = workspace(t);
  const held = holdLockDb(lock);
  held.db.exec("PRAGMA user_version=1");
  const journal = lock + "-journal";
  try {
    assert.equal(enter(plan, journal, "3"), "entered");
    for (const value of [" 3 ", "0x3", "3.0", "3e0", "+3", "03", "2", "-1", "x", "", "99"])
      assert.equal(enter(plan, journal, value), "waited", JSON.stringify(value));
  } finally {
    held.release();
  }
});
