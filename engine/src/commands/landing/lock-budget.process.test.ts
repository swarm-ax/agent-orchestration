import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec } from "../../core/entry.ts";
import { LockMeter, readRecords } from "../../slice-router/record.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { recheckLedger, type RecheckPorts } from "./forge/recheck.ts";
import {
  appendRow,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
} from "./node-compositor-fixture.test.ts";

function fixture(t: TestContext, onWait?: (elapsed: number, release: () => void) => void) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const target = "github.com/org/demo#11";
  const range = JSON.stringify({
    repo: "github.com/org/demo",
    target,
    base: fx.base,
    head: fx.head,
    base_ref: "main",
    draft: false,
    merge_queue: false,
  });
  const adapter = makeAdapter(
    join(fx.dir, "adapter"),
    `if req["operation"] == "read": print(${JSON.stringify(range)})\nelif req["operation"] == "status": print('{"status":"not admitted"}')\nelse: sys.exit(2)`,
  );
  const ledger = join(fx.dir, "state", "ledger.jsonl");
  const receipt = join(fx.dir, "receipt.json");
  const lock = ledger + ".reviews.lock.sqlite";
  appendRow(ledger, cleanRow(target, fx.base, fx.head, "review"));
  const before = readFileSync(ledger, "utf8");
  writeFileSync(lock, "", { mode: 0o600 });
  const held = tryLockDb(lock);
  assert.ok(held);
  t.after(() => held.release());
  const args = [
    "--ref",
    target,
    "--target",
    target,
    "--risk",
    "low",
    "--repo-dir",
    fx.repo,
    "--adapter",
    adapter,
    "--assets",
    fx.assets,
    "--ledger",
    ledger,
  ];
  let now = 100;
  t.mock.method(globalThis.performance, "now", () => now);
  t.mock.method(Atomics, "wait", (...wait: Parameters<typeof Atomics.wait>) => {
    const ms = wait[3] ?? 0;
    now += ms;
    assert.ok(now < 31_000, "the lock wait exceeded 30 seconds");
    onWait?.(now - 100, held.release);
    return "timed-out";
  });
  return { ...fx, args, adapter, ledger, receipt, lock, before };
}

for (const seconds of [0, 2, 60]) {
  void test(`land-check lock timeout with wait-checks deadline ${seconds || "absent"}`, (t) => {
    const { repo, env, args, ledger, receipt, lock, before } = fixture(t);
    const operation = seconds
      ? ["--operation", "merge", "--wait-checks"]
      : ["--write-receipt", receipt];
    const meter = new LockMeter();
    const observation = { meter, timedOut: false };
    const result = landCheckCmd(
      [...args, ...operation],
      {
        cwd: repo,
        env: { ...env, AO_WAIT_CHECKS_BUDGET_SECONDS: String(seconds) },
      },
      observation,
    );
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, seconds === 2 ? 3 : 1, result.stdout);
    assert.equal(
      result.stdout,
      seconds === 2
        ? "action: wait-checks budget expired\n"
        : `action: reviews lock busy for >30s (${lock}); check active orch processes and rerun land-check\n`,
    );
    assert.equal(meter.waitMs, seconds === 2 ? 2_000 : 30_000);
    assert.equal(observation.timedOut, true);
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.equal(existsSync(ledger + ".gates.json"), false);
    assert.equal(existsSync(receipt), false);
  });
}

void test("a preflight wait spends the budget of a later execution recheck", (t) => {
  let firstWait = 0;
  const fx = fixture(t, (elapsed, release) => {
    if (firstWait || elapsed < 40) return;
    firstWait = elapsed;
    release();
  });
  let reads = 0;
  const meter = new LockMeter();
  const observation = { meter, timedOut: false };
  const result = landCheckCmd(
    [...fx.args, "--operation", "merge"],
    {
      cwd: fx.repo,
      env: { ...fx.env, AO_REVIEWS_LOCK_TIMEOUT_MS: "100" },
      exec: (request) => {
        if (
          request.file === fx.adapter &&
          (JSON.parse(Buffer.from(request.input).toString("utf8")) as { operation: string })
            .operation === "read" &&
          ++reads === 2
        ) {
          const held = tryLockDb(fx.lock);
          assert.ok(held);
          t.after(() => held.release());
        }
        return spawnUtf8Exec(request);
      },
    },
    observation,
  );
  assert.equal(reads, 2, JSON.stringify(result));
  assert.ok(firstWait >= 40);
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, 1, result.stdout);
  assert.equal(meter.waitMs, 100);
  assert.equal(readFileSync(fx.ledger, "utf8"), fx.before);
  assert.equal(existsSync(fx.ledger + ".gates.json"), false);
});

void test("a landing lock timeout skips hybrid shadow replay and records the wait", async (t) => {
  const started = Date.now();
  let wall = started;
  const fx = fixture(t, (wait) => {
    wall = started + 25 + wait;
  });
  t.mock.method(Date, "now", () => wall);
  const { runPorted } = await import("../../slice-router/wire.ts");
  const { dispatchSliceC } = await import("../../slice-router/slice-c.ts");
  const env = {
    ...fx.env,
    AO_ENGINE: "hybrid",
    AO_ENGINE_SHADOW: "1",
    AO_REVIEWS_LOCK_TIMEOUT_MS: "100",
  };
  const lines: string[] = [];
  let pythonCalls = 0;
  // Exercise the shadow branch through an already eligible form. Land-check itself is not
  // eligible for shadow comparison on this stack.
  const exit = await runPorted(["classify"], {
    env,
    cwd: fx.repo,
    node: true,
    native: false,
    proven: new Set(),
    load: () => Promise.resolve(dispatchSliceC),
    beforeRun: () => ({
      status: "run",
      argv: ["land-check", ...fx.args, "--write-receipt", fx.receipt],
    }),
    python: () => {
      pythonCalls++;
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
    stdout: (line) => {
      lines.push(line);
    },
  });
  assert.equal(exit, 1, lines.join(""));
  assert.equal(pythonCalls, 0);
  assert.ok(lines.join("").includes("reviews lock busy"));
  const row = readRecords(env).records[0];
  assert.ok(row);
  assert.equal(row.exit, 1);
  assert.equal(row.lock_wait_ms, 100);
  assert.equal(row.ms - row.lock_wait_ms, 25);
  assert.equal(row.shadow, undefined);
  assert.equal(readFileSync(fx.ledger, "utf8"), fx.before);
  assert.equal(existsSync(fx.receipt), false);
});

void test("recheck releases the lock before refreshing and revalidates at most eight times", () => {
  let locked = false;
  let revision = 0;
  let reloads = 0;
  let decisions = 0;
  let effects = 0;
  const ports: RecheckPorts = {
    lock: (_deadline, work) => {
      locked = true;
      revision++;
      try {
        return work();
      } finally {
        locked = false;
      }
    },
    revision: () => revision,
    refreshLocked: () => {
      assert.equal(locked, false);
      reloads++;
    },
  };
  const args = {
    _landing_evidence_revision: revision,
    _revalidate_ledger_decision: () => {
      assert.equal(locked, false);
      decisions++;
      return null;
    },
  };
  const stop = recheckLedger(args, ports, undefined, () => effects++);
  assert.equal(stop?.rc, 3);
  assert.deepEqual([revision, reloads, decisions, effects], [8, 8, 8, 0]);
});
