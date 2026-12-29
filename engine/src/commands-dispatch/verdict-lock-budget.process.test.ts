import assert from "node:assert/strict";
import {
  appendFileSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { reviewsLockBudget } from "../commands/review/reviews-lock.ts";
import { tryLockDb } from "../commands/shared/lock-db.ts";
import { runDispatchCheck } from "./entry.ts";
import { flags, lines, receipt, round, sandbox } from "./verdict-harness.process.test.ts";

function fixture(t: TestContext, role = "reviewer") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dispatch-budget-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const start = lines(receipt({ role }));
  const box = sandbox({ name: "budget", ledger: start, env: { _AO_HANDED_OFF: "1" } }, base);
  const ledger = join(box.home, "ledger.jsonl");
  const env = {
    cwd: box.cwd,
    repoRoot: box.work,
    assetsPath: join(box.home, "assets.yaml"),
    env: box.env,
  };
  return { ledger, env, start };
}

function hold(path: string) {
  closeSync(openSync(path, "a", 0o600));
  const lock = tryLockDb(path);
  assert.ok(lock);
  return lock;
}

for (const name of ["reviews", "retro", "gates"]) {
  void test(`dispatch stops at the shared ${name} timeout without writing or deferring`, (t) => {
    const { ledger, env, start } = fixture(t, name === "retro" ? "implementer" : "reviewer");
    if (name === "gates") writeFileSync(ledger + ".gates.json", "{}\n");
    const path = ledger + "." + (name === "gates" ? "gates.json" : name) + ".lock.sqlite";
    const held = hold(path);
    const lockMeter = { waitMs: 0, attempts: 0 };
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.method(Atomics, "wait", (_a: unknown, _i: unknown, _v: unknown, ms: number) => {
      now += ms;
      if (now > 200) throw new Error("wait exceeded budget");
      return "timed-out";
    });
    try {
      const result = runDispatchCheck(flags(), {
        ...env,
        lockMeter,
        env: { ...env.env, AO_REVIEWS_LOCK_TIMEOUT_MS: "100" },
      });
      assert.deepEqual(result, {
        status: "handled",
        exitCode: 1,
        stderr: "",
        stdout: `action: ${name} lock busy for >0.1s (${path}); check active orch processes and rerun dispatch-check\n`,
      });
      assert.ok(now >= 100 && now < 101);
      assert.deepEqual(lockMeter, { waitMs: Math.round(now), attempts: 1 });
      assert.equal(readFileSync(ledger, "utf8"), start);
    } finally {
      held.release();
    }
  });
}

for (const [wait, fourth] of [
  [4999, 0],
  [5000, 0],
  [4999, 1],
] as const) {
  void test(`three same-PR conflicts with ${wait} ms waited and ${fourth} ms on the last lock`, (t) => {
    const { ledger, env, start } = fixture(t);
    const lockBudget = reviewsLockBudget(env.env);
    const lockMeter = { waitMs: 0, attempts: 0 };
    const path = ledger + ".reviews.lock.sqlite";
    const reloads: number[] = [];
    let now = 0;
    t.mock.method(performance, "now", () => now);
    let expected = start;
    let held: ReturnType<typeof hold> | undefined;
    let waits = 0;
    let reads = 0;
    t.mock.method(Atomics, "wait", () => {
      assert.ok(held);
      held.release();
      held = undefined;
      now += [1500, 1500, wait - 3000, fourth][waits++] ?? 0;
      return "timed-out";
    });
    const out = runDispatchCheck(
      flags(),
      { ...env, lockBudget, lockMeter },
      {
        onLedgerRead: (inside) => {
          assert.equal(inside, false);
          hold(path).release();
          if (++reads === 4 && fourth > 0) held = hold(path);
        },
        beforeLock: () => {
          held = hold(path);
        },
        onReload: (attempt, serialized) => {
          if (!serialized) hold(path).release();
          reloads.push(attempt);
        },
        insideLock: (attempt) => {
          const tail = lines(round({ event: "dispatch-check", run_id: "competing-" + attempt }));
          appendFileSync(ledger, tail);
          expected += tail;
        },
      },
    );
    assert.equal(lockBudget.lockWaitMs, wait + fourth);
    assert.equal(reads, wait === 5000 ? 3 : 4);
    assert.deepEqual(lockMeter, { waitMs: wait + fourth, attempts: reads });
    if (wait + fourth < 5000) {
      assert.deepEqual(reloads, [1, 2, 3]);
      assert.equal(out.status, "handled");
      assert.equal(out.exitCode, 0);
    } else {
      assert.deepEqual(out, { status: "defer", reason: "the ledger changed meanwhile" });
      assert.deepEqual(reloads, [1, 2]);
      assert.equal(readFileSync(ledger, "utf8"), expected);
    }
  });
}

for (const limit of [0, 10]) {
  void test(`a successful lock with wait rounded to the ${limit} ms limit allows attempt four`, (t) => {
    const { ledger, env } = fixture(t);
    const lockBudget = reviewsLockBudget(env.env, limit);
    let now = 0;
    let held: ReturnType<typeof hold> | undefined;
    let serialized = false;
    t.mock.method(performance, "now", () => now);
    t.mock.method(Atomics, "wait", () => {
      assert.ok(held);
      now = limit - 0.25;
      held.release();
      held = undefined;
      return "timed-out";
    });
    const out = runDispatchCheck(
      flags(),
      { ...env, lockBudget },
      {
        beforeLock: (attempt) => {
          if (limit > 0 && attempt === 0) held = hold(ledger + ".reviews.lock.sqlite");
        },
        insideLock: (attempt) => {
          appendFileSync(
            ledger,
            lines(round({ event: "dispatch-check", run_id: "other-" + attempt })),
          );
        },
        onReload: (_attempt, last) => {
          serialized = last;
        },
      },
    );
    assert.equal(lockBudget.lockWaitMs, limit);
    assert.equal(out.status, "handled");
    assert.equal(out.exitCode, 0, out.stdout);
    assert.ok(serialized);
  });
}
