import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { scratchRoot } from "../../tooling/scratch-root.ts";
import { boundedLock, LockMeter, underReviewsLock } from "../commands/review/reviews-lock.ts";
import { readRecords, recordCall } from "./record.ts";

const { reviewsLockPath } = await import("../commands/landing/forge/state-files.ts");
const { runPorted } = await import("./wire.ts");
const LOCK_DB = new URL("../commands/shared/lock-db.ts", import.meta.url).href;
const HELD_MS = 400;
const ARGV = ["select", "--role", "reviewer"];

/** Another process holding the reviews lock of `ledger`; it lets go `ms` after it says so. */
async function holder(ledger: string, ms: number) {
  const script = `import { holdLockDb } from ${JSON.stringify(LOCK_DB)};
    const held = holdLockDb(${JSON.stringify(reviewsLockPath(ledger))});
    process.stdout.write("held");
    setTimeout(() => held.release(), ${ms});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  await once(child.stdout, "data");
  return { child, closed };
}

async function box(run: (ledger: string, env: Record<string, string>) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(scratchRoot(), "lock-telemetry-")));
  try {
    const ledger = join(root, "ledger.jsonl");
    writeFileSync(ledger, "");
    await run(ledger, { XDG_STATE_HOME: root, HOME: root });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

const rows = (env: Record<string, string>) => readRecords(env).records;

await test("a handled call records the time it waited for a held reviews lock", async () => {
  await box(async (ledger, env) => {
    const held = await holder(ledger, HELD_MS);
    const meter = new LockMeter();
    underReviewsLock(ledger, undefined, () => true, meter);
    recordCall(env, ARGV, Date.now() - HELD_MS, { exit: 0 }, meter);
    await held.closed;
    const [row] = rows(env);
    assert.ok((row?.lock_wait_ms ?? 0) >= HELD_MS / 2, JSON.stringify(row));
    assert.ok((row?.ms ?? 0) >= HELD_MS, "ms stays the wall clock");
    assert.equal(Object.hasOwn(row ?? {}, "attempts"), false);
  });
});

await test("a deferred call records its tries and the wait of a lock it gave up on", async () => {
  await box(async (ledger, env) => {
    const held = await holder(ledger, 60_000);
    try {
      const meter = new LockMeter();
      meter.attempts = 2;
      assert.throws(() => underReviewsLock(ledger, boundedLock(0.2), () => true, meter));
      recordCall(env, ARGV, Date.now(), { defer: "the reviews lock stayed busy" }, meter);
      const [row] = rows(env);
      assert.equal(row?.defer, "the reviews lock stayed busy");
      assert.equal(row.attempts, 2);
      assert.ok((row.lock_wait_ms ?? 0) >= 150, JSON.stringify(row));
    } finally {
      held.child.kill();
      await held.closed;
    }
  });
});

await test("each routed call has its own meter and omits what stayed at zero", async () => {
  await box(async (_ledger, env) => {
    const run = (tries: number) =>
      runPorted(["policy"], {
        native: false,
        node: true,
        env: { ...env, AO_ENGINE: "hybrid" },
        cwd: env.HOME ?? "",
        read: () => undefined,
        load: () =>
          Promise.resolve((_command, _argv, { route }) => {
            const meter = route.lockMeter;
            assert.ok(meter !== undefined);
            assert.equal(meter.attempts, 0);
            meter.attempts = tries;
            return { status: "handled", exitCode: 0, stdout: "", stderr: "" };
          }),
        proven: new Set(["policy"]),
        random: () => 1,
        stdout: () => {},
        stderr: () => {},
      });
    await run(3);
    await run(0);
    assert.deepEqual(
      rows(env).map((row) => [row.attempts, row.lock_wait_ms]),
      [
        [3, undefined],
        [undefined, undefined],
      ],
    );
  });
});
