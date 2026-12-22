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

import { holdLockDb, tryLockDb } from "../commands/shared/lock-db.ts";
import { withPlanLock } from "./lock.ts";

const lockModule = new URL("./lock.ts", import.meta.url).href;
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
      timeout: 10_000,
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

void test("AO_PLAN_LOCK_FD of a parent that no longer holds the lock takes the lock here", (t) => {
  const { plan, lock } = workspace(t);
  holdLockDb(lock).release();
  // Closed after the test: closing any descriptor of the file drops this process's locks on it.
  const fd = openSync(lock, "r");
  t.after(() => closeSync(fd));
  const other = `import { tryLockDb } from ${JSON.stringify(new URL("../commands/shared/lock-db.ts", import.meta.url).href)};
    console.log(tryLockDb(process.argv[1]) === undefined ? "busy" : "free");`;
  const probe = (): string =>
    spawnSync(process.execPath, ["--input-type=module", "--eval", other, lock], {
      encoding: "utf8",
    }).stdout.trim();
  withPlanLock(plan, () => assert.equal(probe(), "busy"), { AO_PLAN_LOCK_FD: String(fd) });
  assert.equal(probe(), "free");
});

void test("AO_PLAN_LOCK_FD of another file does not enter a held lock", (t) => {
  const { root, plan, lock } = workspace(t);
  writeFileSync(join(root, "other"), "");
  const fd = openSync(join(root, "other"), "r");
  t.after(() => closeSync(fd));
  const code = `
    import { withPlanLock } from ${JSON.stringify(lockModule)};
    withPlanLock(process.argv[1], () => { console.log("ran"); });
  `;
  const held = holdLockDb(lock);
  try {
    for (const value of ["3", "2", "-1", "x", "", "99"]) {
      const run = spawnSync(process.execPath, ["--input-type=module", "--eval", code, plan], {
        encoding: "utf8",
        timeout: 700,
        env: { ...process.env, AO_PLAN_LOCK_FD: value },
        stdio: ["ignore", "pipe", "pipe", fd],
      });
      assert.equal(run.stdout, "", `AO_PLAN_LOCK_FD=${value}`);
      assert.equal(run.signal, "SIGTERM", "it still waits for the holder");
    }
  } finally {
    held.release();
  }
});
