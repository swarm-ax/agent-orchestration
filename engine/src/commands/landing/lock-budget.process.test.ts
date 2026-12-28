import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { recheckLedger, type RecheckPorts } from "./forge/recheck.ts";
import {
  appendRow,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
} from "./node-compositor-fixture.test.ts";

function fixture(t: TestContext) {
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
  t.mock.method(Atomics, "wait", (_buffer, _index, _value, ms = 0) => {
    now += ms;
    assert.ok(now < 31_000, "the lock wait exceeded 30 seconds");
    return "timed-out";
  });
  return { ...fx, args, ledger, receipt, lock, before };
}

for (const seconds of [0, 2, 60]) {
  void test(`land-check lock timeout with wait-checks deadline ${seconds || "absent"}`, (t) => {
    const { repo, env, args, ledger, receipt, lock, before } = fixture(t);
    const operation = seconds
      ? ["--operation", "merge", "--wait-checks"]
      : ["--write-receipt", receipt];
    const result = landCheckCmd([...args, ...operation], {
      cwd: repo,
      env: { ...env, AO_WAIT_CHECKS_BUDGET_SECONDS: String(seconds) },
    });
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, seconds === 2 ? 3 : 1, result.stdout);
    assert.equal(
      result.stdout,
      seconds === 2
        ? "action: wait-checks budget expired\n"
        : `action: reviews lock busy for >30s (${lock}); check active orch processes and rerun land-check\n`,
    );
    assert.equal(Reflect.get(result, "lockWaitMs"), seconds === 2 ? 2_000 : 30_000);
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.equal(existsSync(ledger + ".gates.json"), false);
    assert.equal(existsSync(receipt), false);
  });
}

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
