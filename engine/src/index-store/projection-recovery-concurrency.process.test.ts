import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  acknowledge,
  build,
  checkIntegrity,
  dbPath,
  expectOp,
  identity,
  jsonLine,
  manifest,
  prepare,
  query,
  sandbox,
  seed,
  sendBuild,
  snapshot,
  validate,
} from "../../tooling/tests/projection-recovery-fixture.ts";
import { withHelper } from "../../tooling/tests/projection-recovery-wire.ts";
import { appendLocked, LEDGER_LOCK, ROTATE_BYTES } from "../commands/ledger/store.ts";
import { acquireLockDb, busy } from "./locks.ts";

async function writerAdmission(ledger: string): Promise<ReturnType<typeof acquireLockDb>> {
  const end = performance.now() + 5000;
  for (;;) {
    try {
      return acquireLockDb(ledger + LEDGER_LOCK);
    } catch (error) {
      if (!busy(error) || performance.now() >= end) throw error;
      await delay(10);
    }
  }
}

void test("staged build lets a canonical writer append and validates its new row", async (t) => {
  const box = sandbox(t);
  seed(box);
  const generation = randomUUID().replaceAll("-", "");
  await withHelper(
    box,
    async (helper) => {
      sendBuild(helper, generation);
      await snapshot(helper, manifest(box));
      assert.equal((await expectOp(helper, "pause")).name, "staged");
      assert.equal(
        appendLocked(
          box.ledger,
          false,
          () => jsonLine({ idempotency_key: "concurrent" }),
          undefined,
          ROTATE_BYTES,
        ),
        true,
      );
      helper.send({ op: "resume" });
      await validate(helper, box);
      await acknowledge(helper, generation);
    },
    { TEST_PHASE: "staged" },
  );
  const result = await query(box, generation, identity("concurrent"));
  assert.equal(result.found, true);
  assert.equal(result.scanned, 0, "validation should have indexed the concurrent append");
});

const buildPhases = [
  "elected",
  "setup",
  "staged",
  "commit",
  "built",
  "checkpoint",
  "integrity",
  "closed",
  "validate",
];
const publishedPhases = ["replay", "committed", "finish"];

for (const phase of buildPhases) {
  void test(`SIGKILL at build phase ${phase} releases locks and permits a clean generation`, async (t) => {
    const box = sandbox(t);
    seed(box);
    await withHelper(
      box,
      async (helper) => {
        sendBuild(helper, randomUUID().replaceAll("-", ""));
        if (phase === "elected") await expectOp(helper, "elected");
        else {
          await snapshot(helper, manifest(box));
          if (phase === "validate") await validate(helper, box);
          assert.equal((await expectOp(helper, "pause")).name, phase);
        }
        helper.kill();
      },
      { TEST_PHASE: phase },
      true,
    );
    const recovered = await build(box);
    assert.equal((await query(box, recovered, identity("seed"))).found, true);
    checkIntegrity(dbPath(box, recovered));
    checkIntegrity(box.ledger + ".rebuild.lock.sqlite");
  });
}

for (const phase of publishedPhases) {
  void test(`SIGKILL during ${phase} leaves the published generation recoverable`, async (t) => {
    const box = sandbox(t);
    seed(box);
    const generation = await build(box);
    if (phase !== "finish") seed(box, "tail");
    await withHelper(
      box,
      async (helper) => {
        prepare(helper, box, generation, identity("tail"));
        if (phase === "finish") {
          assert.equal((await expectOp(helper, "candidates")).found, false);
          assert.equal(
            appendLocked(
              box.ledger,
              false,
              () => jsonLine({ idempotency_key: "tail" }),
              undefined,
              ROTATE_BYTES,
            ),
            true,
          );
          helper.send({ op: "finish", files: manifest(box) });
        }
        assert.equal((await expectOp(helper, "pause")).name, phase);
        helper.kill();
      },
      { TEST_PHASE: phase },
      true,
    );
    const recovered = await query(box, generation, identity("tail"));
    assert.equal(recovered.found, true);
    assert.equal(recovered.scanned, phase === "committed" ? 0 : 1);
    assert.equal(
      readFileSync(box.ledger, "utf8"),
      jsonLine({ idempotency_key: "seed" }) + jsonLine({ idempotency_key: "tail" }),
    );
    for (const path of [
      dbPath(box, generation),
      box.ledger + ".lock.sqlite",
      box.ledger + ".usage.lock.sqlite",
    ]) {
      checkIntegrity(path);
    }
  });
}

void test("EOF before finish releases the stream locks and the next prepare sees the durable append", async (t) => {
  const box = sandbox(t);
  seed(box);
  const generation = await build(box);
  await withHelper(box, async (helper) => {
    prepare(helper, box, generation, identity("once"));
    assert.equal((await expectOp(helper, "candidates")).found, false);
    assert.equal(
      appendLocked(
        box.ledger,
        true,
        () => jsonLine({ idempotency_key: "once" }),
        undefined,
        ROTATE_BYTES,
      ),
      true,
    );
  });
  const replay = await query(box, generation, identity("once"));
  assert.equal(replay.found, true);
  assert.equal(replay.scanned, 1);
  assert.equal(readFileSync(box.ledger, "utf8").split("\n").filter(Boolean).length, 2);
});

void test("concurrent prepare and finish sessions keep every writer and deduplicate shared identities", async (t) => {
  const box = sandbox(t);
  seed(box);
  const generation = await build(box);
  const keys = ["seed", "same", "two", "seed", "same", "five"];
  const sessions = keys.map((key) =>
    withHelper(box, async (helper) => {
      // The writer lock keeps the prepare manifest current until the helper acquires its own locks.
      const writer = await writerAdmission(box.ledger);
      try {
        prepare(helper, box, generation, identity(key));
        const result = await expectOp(helper, "candidates");
        assert.equal(typeof result.found, "boolean");
        if (key === "seed") assert.equal(result.found, true);
        if (result.found === true) helper.send({ op: "cancel" });
        else {
          seed(box, key);
          helper.send({ op: "finish", files: manifest(box) });
        }
        await expectOp(helper, "done");
      } finally {
        writer.release();
      }
    }),
  );
  for (const result of await Promise.allSettled(sessions)) {
    if (result.status === "rejected") throw result.reason;
  }
  assert.deepEqual(
    readFileSync(box.ledger, "utf8").trimEnd().split("\n").sort(),
    ["five", "same", "seed", "two"].map((idempotency_key) => JSON.stringify({ idempotency_key })),
  );
  checkIntegrity(dbPath(box, generation));
});

void test("only the elected helper can build while competing rebuild clients wait", async (t) => {
  const box = sandbox(t);
  seed(box);
  const winner = randomUUID().replaceAll("-", "");
  const loser = randomUUID().replaceAll("-", "");
  await withHelper(box, async (helper) => {
    sendBuild(helper, winner);
    await expectOp(helper, "elected");
    await withHelper(box, async (competitor) => {
      sendBuild(competitor, loser);
      const result = await expectOp(competitor, "scan");
      assert.equal(result.busy, true);
      assert.equal(result.code, 5);
    });
    helper.send({ op: "snapshot", files: manifest(box) });
    await validate(helper, box);
    await acknowledge(helper, winner);
  });
  assert.equal((await query(box, winner, identity("seed"))).found, true);
});

void test("a helper opens a generation after an exclusive SQLite header lock clears", async (t) => {
  const box = sandbox(t);
  seed(box);
  const generation = await build(box);
  await withHelper(
    box,
    async (helper) => {
      prepare(helper, box, generation, identity("seed"));
      assert.equal((await expectOp(helper, "pause")).name, "setup");
      {
        using holder = new DatabaseSync(dbPath(box, generation));
        holder.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
        helper.send({ op: "resume" });
        assert.equal((await expectOp(helper, "pause")).name, "setup");
      }
      helper.send({ op: "resume" });
      assert.equal((await expectOp(helper, "candidates")).found, true);
      helper.send({ op: "cancel" });
      await expectOp(helper, "done");
    },
    { TEST_PHASE: "setup" },
  );
});
