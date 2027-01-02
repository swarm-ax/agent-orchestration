import assert from "node:assert/strict";
import fs, { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import {
  ARCHIVE,
  landCheckCmd,
  makeDirectFixture,
  runDirectChain,
  STALE,
  TARGET,
  type DirectFx,
} from "./direct-publication-chain.process.test.ts";
import { fixture as planFixture } from "./plan-publication-fixture.test.ts";

const eventsOf = (ledger: string): string[] =>
  readFileSync(ledger, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => String((JSON.parse(line) as Record<string, unknown>)["event"]));

const indexKeys = (index: string): string[] =>
  existsSync(index) ? Object.keys(JSON.parse(readFileSync(index, "utf8")) as object) : [];

void test("direct path: first-attempt gate telemetry and resolution keep base budgets", async (t) => {
  const withClock = (releaseAt: number, onRelease: () => void) => {
    let elapsed = 0;
    const clock = t.mock.method(globalThis.performance, "now", () => 100_000 + elapsed);
    const pause = t.mock.method(Atomics, "wait", (...a: Parameters<typeof Atomics.wait>) => {
      elapsed += a[3] ?? 0;
      if (elapsed >= releaseAt) onRelease();
      if (elapsed > 31_000) throw new Error("overrun");
      return "timed-out";
    });
    return {
      elapsed: () => elapsed,
      restore: () => (pause.mock.restore(), clock.mock.restore()),
    };
  };
  for (const kind of ["gates", "writer"] as const)
    for (const mode of ["free", "busy-65ms", "exhausted"] as const)
      await t.test(`first-attempt resolution: ${kind} lock ${mode}`, () => {
        const fx = makeDirectFixture(t, { mode: "forge-state" });
        const cap = { repo: "demo", ref: TARGET, event: "review-cap", decision: "ask" };
        fx.reset([fx.review, cap]);
        const index = `${fx.ledger}.gates.json`;
        const lockFile = kind === "writer" ? fx.writerLock : `${index}.lock.sqlite`;
        const seed = fx.native({ env: { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" } });
        assert.equal(seed.status === "handled" ? seed.exitCode : -1, 3);
        assert.deepEqual(indexKeys(index), [`land-check:demo/${TARGET}`]);
        writeFileSync(fx.ledger, `${JSON.stringify(fx.review)}\n`);
        writeFileSync(fx.receipt, STALE);
        let [held, armed] = [undefined as ReturnType<typeof tryLockDb>, false];
        const releaseAt = mode === "busy-65ms" ? 65 : Number.POSITIVE_INFINITY;
        const timer = withClock(releaseAt, () => {
          held?.release();
          held = undefined;
        });
        const { lstatSync: origLstat } = fs;
        // Acquire writerLock once recordGate starts reading the gate index (after publish unlocks).
        const hooked =
          mode !== "free" && kind === "writer"
            ? t.mock.method(fs, "lstatSync", (...a: Parameters<typeof origLstat>) => {
                if (!armed && a[0] === `${index}.lock.sqlite`) {
                  armed = true;
                  writeFileSync(lockFile, "", { mode: 0o600, flag: "a" });
                  held = tryLockDb(lockFile);
                  assert.ok(held);
                }
                return origLstat(...a);
              })
            : undefined;
        if (mode !== "free" && kind === "gates") {
          writeFileSync(lockFile, "", { mode: 0o600, flag: "a" });
          held = tryLockDb(lockFile);
          assert.ok(held);
        }
        syncBuiltinESMExports();
        let res: ReturnType<DirectFx["native"]>;
        try {
          res = fx.native({ env: { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" } });
        } finally {
          hooked?.mock.restore();
          timer.restore();
          syncBuiltinESMExports();
          held?.release();
        }
        assert.ok(res.status === "handled" && res.exitCode === 0, JSON.stringify(res));
        assert.notEqual(fx.receiptText(), STALE);
        if (mode === "exhausted") {
          assert.ok(res.stdout.includes("gate telemetry could not be recorded"), res.stdout);
          assert.deepEqual(indexKeys(index), [`land-check:demo/${TARGET}`]);
          assert.deepEqual(eventsOf(fx.ledger), ["review-round"]);
          assert.ok(
            timer.elapsed() >= 29_000,
            `expected 30s base budget, got ${timer.elapsed()}ms`,
          );
        } else {
          assert.ok(!res.stdout.includes("gate telemetry could not be recorded"), res.stdout);
          assert.deepEqual(indexKeys(index), []);
          assert.deepEqual(eventsOf(fx.ledger), ["review-round", "gate"]);
        }
      });

  for (const kind of ["gates", "writer"] as const)
    await t.test(`first-attempt initial refusal hold: ${kind} lock busy 65ms`, () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      const cap = { repo: "demo", ref: TARGET, event: "review-cap", decision: "ask" };
      fx.reset([fx.review, cap]);
      const index = `${fx.ledger}.gates.json`;
      const lockFile = kind === "writer" ? fx.writerLock : `${index}.lock.sqlite`;
      writeFileSync(lockFile, "", { mode: 0o600, flag: "a" });
      let held = tryLockDb(lockFile);
      assert.ok(held);
      const drop = () => {
        held?.release();
        held = undefined;
      };
      const timer = withClock(65, drop);
      let res: ReturnType<DirectFx["native"]>;
      try {
        res = fx.native({ env: { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" } });
      } finally {
        timer.restore();
        drop();
      }
      assert.ok(res.status === "handled" && res.exitCode === 3, JSON.stringify(res));
      assert.ok(!res.stdout.includes("gate telemetry could not be recorded"), res.stdout);
      assert.deepEqual(indexKeys(index), [`land-check:demo/${TARGET}`]);
      assert.deepEqual(eventsOf(fx.ledger), ["review-round", "review-cap", "gate", "friction"]);
    });
});

void test("direct path: retry telemetry, resolution, deadline, and merge-chain share budget", async (t) => {
  const withBudgetClock = (releaseAt = Number.POSITIVE_INFINITY, onRelease?: () => void) => {
    let waited = 0;
    const now = globalThis.performance.now.bind(globalThis.performance);
    const clock = t.mock.method(globalThis.performance, "now", () => now() + waited);
    const pause = t.mock.method(Atomics, "wait", (...a: Parameters<typeof Atomics.wait>) => {
      waited += a[3] ?? 0;
      if (waited >= releaseAt) onRelease?.();
      if (waited > 31_000) throw new Error("overrun");
      return "timed-out";
    });
    return {
      waited: () => waited,
      advance: (ms: number) => void (waited += ms),
      restore: () => (pause.mock.restore(), clock.mock.restore()),
    };
  };
  for (const kind of ["free", "writer", "gates"] as const)
    await t.test(`retry late review-cap hold with lock ${kind}`, () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      fx.reset();
      const index = `${fx.ledger}.gates.json`;
      const lockFile = kind === "writer" ? fx.writerLock : `${index}.lock.sqlite`;
      const timer = withBudgetClock();
      let [fired, held] = [false, undefined as ReturnType<typeof tryLockDb>];
      const { openSync } = fs;
      const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
        if (!fired && String(a[0]).startsWith(join(fx.out, ".orch-")) && a[1] === "wx") {
          fired = true;
          fx.lateCapAsk();
          if (kind !== "free") {
            writeFileSync(lockFile, "", { mode: 0o600, flag: "a" });
            held = tryLockDb(lockFile);
            assert.ok(held);
          }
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
      if (kind === "free") {
        assert.deepEqual(indexKeys(index), [`land-check:demo/${TARGET}`]);
        assert.deepEqual(eventsOf(fx.ledger), ["review-round", "review-cap", "gate", "friction"]);
      } else {
        assert.ok(res.stdout.includes("gate telemetry could not be recorded"), res.stdout);
        assert.deepEqual(indexKeys(index), []);
        assert.deepEqual(eventsOf(fx.ledger), ["review-round", "review-cap"]);
      }
    });

  for (const mode of ["free", "busy-65ms"] as const)
    await t.test(`retry gate resolution after rotation: gates lock ${mode}`, () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      const cap = { repo: "demo", ref: TARGET, event: "review-cap", decision: "ask" };
      fx.reset([fx.review, cap]);
      const index = `${fx.ledger}.gates.json`;
      const lockFile = `${index}.lock.sqlite`;
      const seed = fx.native({ env: { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" } });
      assert.equal(seed.status === "handled" ? seed.exitCode : -1, 3);
      writeFileSync(fx.ledger, `${JSON.stringify(fx.review)}\n`);
      writeFileSync(fx.receipt, STALE);
      let [fired, held] = [false, undefined as ReturnType<typeof tryLockDb>];
      const timer = withBudgetClock(mode === "busy-65ms" ? 65 : Number.POSITIVE_INFINITY, () => {
        held?.release();
        held = undefined;
      });
      const { openSync } = fs;
      const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
        if (!fired && String(a[0]).startsWith(join(fx.out, ".orch-")) && a[1] === "wx") {
          fired = true;
          renameSync(fx.ledger, `${fx.ledger}${ARCHIVE}`);
          writeFileSync(fx.ledger, `${JSON.stringify(fx.review)}\n`);
          if (mode === "busy-65ms") {
            writeFileSync(lockFile, "", { mode: 0o600, flag: "a" });
            held = tryLockDb(lockFile);
            assert.ok(held);
          }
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
      assert.ok(res.status === "handled" && res.exitCode === 0, JSON.stringify(res));
      assert.notEqual(fx.receiptText(), STALE);
      if (mode === "free") {
        assert.deepEqual(indexKeys(index), []);
        assert.deepEqual(eventsOf(fx.ledger), ["review-round", "gate"]);
      } else {
        assert.ok(res.stdout.includes("gate telemetry could not be recorded"), res.stdout);
        assert.deepEqual(indexKeys(index), [`land-check:demo/${TARGET}`]);
        assert.ok(timer.waited() < 500, `expected shared 50ms budget, waited ${timer.waited()}ms`);
      }
    });

  await t.test(
    "retry uncontended hold with expired wait-checks deadline still writes telemetry",
    () => {
      const fx = makeDirectFixture(t, { mode: "forge-state" });
      fx.reset();
      const index = `${fx.ledger}.gates.json`;
      const timer = withBudgetClock();
      const deadline = globalThis.performance.now() / 1000 + 60;
      let stages = 0;
      const { openSync } = fs;
      const staged = t.mock.method(fs, "openSync", (...a: Parameters<typeof openSync>) => {
        if (String(a[0]).startsWith(join(fx.out, ".orch-")) && a[1] === "wx") {
          stages++;
          if (stages === 1) {
            renameSync(fx.ledger, `${fx.ledger}${ARCHIVE}`);
            writeFileSync(fx.ledger, `${JSON.stringify(fx.review)}\n`);
          } else if (stages === 2) {
            // Expire wait-checks right before checkReceiptDeadline on the retry publish.
            timer.advance(120_000);
          }
        }
        return openSync(...a);
      });
      syncBuiltinESMExports();
      let res: ReturnType<DirectFx["native"]>;
      try {
        res = fx.native({
          env: { AO_REVIEWS_LOCK_TIMEOUT_MS: "50" },
          private: { _wait_checks_deadline: deadline },
        });
      } finally {
        staged.mock.restore();
        timer.restore();
        syncBuiltinESMExports();
      }
      assert.equal(stages, 2);
      assert.ok(res.status === "handled" && res.exitCode === 3, JSON.stringify(res));
      assert.ok(!res.stdout.includes("gate telemetry could not be recorded"), res.stdout);
      assert.deepEqual(indexKeys(index), [`land-check:demo/${TARGET}`]);
      assert.deepEqual(eventsOf(fx.ledger), ["review-round", "gate"]);
    },
  );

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

void test("plan route: keeps origin/main 30s gate telemetry budget under 65ms contention", (t) => {
  const fx = planFixture(t, "plan-budget");
  fx.reset([]);
  fx.seedGate();
  const index = `${fx.ledger}.gates.json`;
  const seeded = readFileSync(index, "utf8");
  fx.reset([]);
  writeFileSync(index, seeded);
  const lockFile = `${index}.lock.sqlite`;
  assert.ok(indexKeys(index).length > 0);
  writeFileSync(lockFile, "", { mode: 0o600, flag: "a" });
  let [elapsed, held] = [0, tryLockDb(lockFile)];
  assert.ok(held);
  const drop = () => {
    held?.release();
    held = undefined;
  };
  const clock = t.mock.method(globalThis.performance, "now", () => 100_000 + elapsed);
  const pause = t.mock.method(Atomics, "wait", (...a: Parameters<typeof Atomics.wait>) => {
    elapsed += a[3] ?? 0;
    if (elapsed >= 65) drop();
    if (elapsed > 1_000) throw new Error("overrun");
    return "timed-out";
  });
  let res: ReturnType<typeof landCheckCmd>;
  try {
    res = landCheckCmd(["land-check", ...fx.args], {
      cwd: fx.repo,
      env: { ...fx.env, AO_REVIEWS_LOCK_TIMEOUT_MS: "50" },
    });
  } finally {
    pause.mock.restore();
    clock.mock.restore();
    drop();
  }
  assert.ok(res.status === "handled" && res.exitCode === 0, JSON.stringify(res));
  assert.ok(!res.stdout.includes("gate telemetry could not be recorded"), res.stdout);
  assert.deepEqual(indexKeys(index), []);
  assert.ok(eventsOf(fx.ledger).includes("gate"), JSON.stringify(eventsOf(fx.ledger)));
});
