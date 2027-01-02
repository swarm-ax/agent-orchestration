import assert from "node:assert/strict";
import fs, { readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import {
  makeDirectFixture,
  runDirectChain,
  STALE,
  type DirectFx,
} from "./direct-publication-chain.process.test.ts";

void test("direct path: retry telemetry and merge-chain writes share the publication lock budget", async (t) => {
  const withBudgetClock = () => {
    let waited = 0;
    const now = globalThis.performance.now.bind(globalThis.performance);
    const clock = t.mock.method(globalThis.performance, "now", () => now() + waited);
    const pause = t.mock.method(Atomics, "wait", (...a: Parameters<typeof Atomics.wait>) => {
      waited += a[3] ?? 0;
      if (waited > 31_000) throw new Error("overrun");
      return "timed-out";
    });
    return {
      waited: () => waited,
      restore: () => (pause.mock.restore(), clock.mock.restore()),
    };
  };
  for (const kind of ["writer", "gates"] as const)
    await t.test(`late review-cap with ${kind} lock held during retry telemetry`, () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      fx.reset();
      const lockFile = kind === "writer" ? fx.writerLock : `${fx.ledger}.gates.json.lock.sqlite`;
      const timer = withBudgetClock();
      let [fired, held] = [false, undefined as ReturnType<typeof tryLockDb>];
      const { openSync } = fs;
      const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
        if (!fired && String(a[0]).startsWith(join(fx.out, ".orch-")) && a[1] === "wx") {
          fired = true;
          fx.lateCapAsk();
          writeFileSync(lockFile, "", { mode: 0o600, flag: "a" });
          held = tryLockDb(lockFile);
          assert.ok(held);
        }
        return openSync(...a);
      });
      syncBuiltinESMExports();
      let res: ReturnType<DirectFx["native"]>;
      try {
        res = fx.native({ env: { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" } });
      } finally {
        staged.mock.restore();
        timer.restore();
        syncBuiltinESMExports();
        held?.release();
      }
      assert.ok(res.status === "handled" && res.exitCode === 3, JSON.stringify(res));
      assert.ok(res.stdout.includes("review cap ask"), res.stdout);
      assert.equal(fx.receiptText(), STALE);
      assert.ok(timer.waited() < 500, `expected shared 50ms budget, waited ${timer.waited()}ms`);
    });
  await t.test("retry merge-chain re-append with writer lock held shares budget", () => {
    const fx = makeDirectFixture(t, { mode: "forge-state" });
    fx.reset();
    const initial = readFileSync(fx.ledger, "utf8");
    const timer = withBudgetClock();
    let [fired, held] = [false, undefined as ReturnType<typeof tryLockDb>];
    const { openSync } = fs;
    const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
      if (!fired && String(a[0]).startsWith(join(fx.out, ".orch-")) && a[1] === "wx") {
        fired = true;
        writeFileSync(fx.ledger + ".tmp", initial);
        renameSync(fx.ledger + ".tmp", fx.ledger);
        writeFileSync(fx.writerLock, "", { mode: 0o600, flag: "a" });
        held = tryLockDb(fx.writerLock);
        assert.ok(held);
      }
      return openSync(...a);
    });
    syncBuiltinESMExports();
    let out: ReturnType<typeof runDirectChain>;
    try {
      out = runDirectChain(fx, undefined, { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" });
    } finally {
      staged.mock.restore();
      timer.restore();
      syncBuiltinESMExports();
      held?.release();
    }
    assert.equal(out.rc, 3, out.lines.join("\n"));
    assert.equal(fx.receiptText(), STALE);
    assert.ok(timer.waited() < 500, `expected shared 50ms budget, waited ${timer.waited()}ms`);
  });
});
