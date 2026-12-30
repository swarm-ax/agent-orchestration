// The lock-wait budget of one command: what it counts, when it ends, and how it is set.
import assert from "node:assert/strict";
import fs, { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { readLockTable } from "../../commands-routing/select-lock-action.ts";
import { gatesLockPath, reviewsLockPath } from "../landing/forge/state-files.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import {
  reviewsLockBudget,
  ReviewsLockBudget,
  ReviewsLockTimeoutError,
  underReviewsLock,
} from "./reviews-lock.ts";

/** A clock that only `Atomics.wait` and `spend` move. */
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "reviews-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = { now: 0, waits: 0, onWait: (_waits: number): void => undefined };
  // Integral sleep steps keep the mock clock from stalling on a sub-ULP timeout remainder.
  t.mock.method(Math, "random", () => 0.5);
  t.mock.method(performance, "now", () => state.now);
  t.mock.method(Atomics, "wait", (_a: unknown, _i: unknown, _v: unknown, ms: number) => {
    state.now += ms;
    state.onWait(++state.waits);
    return "timed-out";
  });
  const ledger = join(root, "ledger.jsonl");
  const hold = (path: string) => {
    closeSync(openSync(path, "a", 0o600));
    const held = tryLockDb(path);
    assert.ok(held !== undefined);
    return held;
  };
  return { ledger, state, hold };
}

void test("the budget adds up waits over every lock call and never the time a lock is held", (t) => {
  const { ledger, state, hold } = setup(t);
  const budget = new ReviewsLockBudget(200);
  const spendHeld = () => {
    state.now += 10_000;
  };
  underReviewsLock(ledger, budget, spendHeld);
  const waited = () => budget.lockWaitMs;
  assert.equal(waited(), 0);
  let held = hold(reviewsLockPath(ledger));
  state.onWait = (waits) => {
    if (waits === 3) held.release();
  };
  const before = state.now;
  underReviewsLock(ledger, budget, () => {
    assert.equal(budget.lockWaitMs, Math.round(state.now - before));
    spendHeld();
  });
  const first = waited();
  assert.ok(first >= 26 && first <= 44, String(first));

  held = hold(reviewsLockPath(ledger));
  assert.throws(
    () => underReviewsLock(ledger, budget, () => assert.fail("ran without the lock")),
    (error: unknown) => {
      assert.ok(error instanceof ReviewsLockTimeoutError);
      assert.equal(error.path, reviewsLockPath(ledger));
      assert.equal(error.message, `reviews lock busy for >0.2s (${error.path})`);
      return true;
    },
  );
  assert.ok(waited() >= 200 && waited() <= 201, String(waited()));
  held.release();
  // A spent budget still takes a free lock, and waits no more for a held one.
  assert.equal(
    underReviewsLock(ledger, budget, () => "free"),
    "free",
  );
  const gates = gatesLockPath(ledger + ".gates.json");
  const other = hold(gates);
  const { waits } = state;
  assert.throws(() => budget.lock(gates, () => 1), {
    message: `gates lock busy for >0.2s (${gates})`,
  });
  assert.equal(state.waits, waits);
  other.release();
});

void test("a wait nested in a held lock counts, and a throw ends the wait", (t) => {
  const { ledger, state, hold } = setup(t);
  const budget = new ReviewsLockBudget(30_000);
  const gates = gatesLockPath(ledger + ".gates.json");
  const held = hold(gates);
  state.onWait = () => held.release();
  assert.throws(
    () =>
      underReviewsLock(ledger, budget, () =>
        budget.lock(gates, () => {
          throw new RangeError("work");
        }),
      ),
    RangeError,
  );
  const waited = budget.lockWaitMs;
  assert.ok(waited >= 4 && waited <= 6, String(waited));
  state.now += 500;
  assert.equal(budget.lockWaitMs, waited);
});

void test("a remainder smaller than a clock step still ends the wait", (t) => {
  const { state } = setup(t);
  const budget = new ReviewsLockBudget(200);
  assert.equal(budget.waiting("x"), 200);
  state.now = 200 - 2 ** -44;
  assert.equal(budget.waiting("x"), 1);
  budget.stop();
});

void test("AO_REVIEWS_LOCK_TIMEOUT_MS is a positive integer, else 30 s; a deadline lowers it", () => {
  const limit = (value?: string, max?: number) =>
    reviewsLockBudget({ AO_REVIEWS_LOCK_TIMEOUT_MS: value }, max).limitMs;
  assert.equal(limit("200"), 200);
  for (const bad of [
    undefined,
    "",
    "0",
    "-5",
    "1.5",
    "1e3",
    " 200",
    "200\n",
    "abc",
    "9".repeat(10),
  ])
    assert.equal(limit(bad), 30_000, String(bad));
  assert.deepEqual(
    [
      limit(undefined, 1_000),
      limit("200", 1_000),
      limit("200", 0),
      limit("200", -1),
      limit("200", Number.NaN),
    ],
    [1_000, 200, 0, 0, 0],
  );
});

await test("the lock table reader continues after a procfs-sized short read", (t) => {
  const home = mkdtempSync(join(tmpdir(), "select-lock-table-"));
  const path = join(home, "locks");
  const lines = "1: POSIX ADVISORY READ 111 00:10:111 0 EOF\n".repeat(145);
  const last = "146: POSIX ADVISORY WRITE 222 00:10:222 0 EOF";
  writeFileSync(path, lines + last + "\n");
  const read = fs.readSync;
  const short = t.mock.method(
    fs,
    "readSync",
    (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) =>
      read(fd, buffer, offset, Math.min(length, 4095), position),
  );
  syncBuiltinESMExports();
  try {
    assert.equal(readLockTable(path)?.includes(last), true);
  } finally {
    short.mock.restore();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  }
});
