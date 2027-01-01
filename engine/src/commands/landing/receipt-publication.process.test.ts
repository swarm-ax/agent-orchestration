import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import { landingReviewsLock, nodeStateFiles } from "./forge/entry.ts";
import { publishReceipt } from "./receipt-publication.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "receipt-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, "evidence");
  const target = join(dir, "chosen");
  const realpath = () => ledger;
  const locks = landingReviewsLock(
    {},
    realpath,
    () => performance.now() / 1000,
    () => undefined,
  );
  const output = { target, bytes: "new", stage: nodeStateFiles(dir).stageText };
  writeFileSync(target, "old");
  writeFileSync(ledger, "original\n");
  const read = () => readFileSync(target, "utf8");
  const staged = () => readdirSync(dir).filter((n) => n.startsWith(".orch-"));
  const assertLocks = (held: boolean) => {
    for (const suffix of [".reviews.lock.sqlite", ".write.lock.sqlite"]) {
      const lock = tryLockDb(ledger + suffix);
      lock?.release();
      assert.equal(lock === undefined, held, suffix);
    }
  };
  const request = {
    locks,
    ledger,
    realpath,
    deadline: undefined,
    current: () => true,
    inputs: () => assertLocks(true),
    validateEffect: () => assertLocks(true),
    prepareTarget: () => {
      assertLocks(false);
      return () => true;
    },
  };
  return { dir, ledger, request, output, read, staged, assertLocks };
}

void test("check-only and combined consumption use both writer locks", (t) => {
  const { dir, ledger, request, output, read, staged, assertLocks } = setup(t);
  assert.equal(publishReceipt(request), "checked");
  assert.equal(read(), "old");
  assert.deepEqual(staged(), []);
  const consumeLocked = () => {
    assertLocks(true);
    assert.equal(read(), "old");
    const [temp] = staged();
    assert.ok(temp !== undefined);
    assert.equal(statSync(join(dir, temp)).mode & 0o777, 0o600);
    writeFileSync(ledger, "consumed\n", { flag: "a" });
  };
  assert.equal(publishReceipt({ ...request, output, consumeLocked }), "published");
  assert.equal(readFileSync(ledger, "utf8"), "original\nconsumed\n");
  assert.equal(read(), "new");
  assert.deepEqual(staged(), []);
  assertLocks(false);
});

void test("a second invalidation holds outside the locks with no consumption", (t) => {
  const { ledger, request, output, read, staged, assertLocks } = setup(t);
  for (const retried of [false, true]) {
    const prepareTarget = () => {
      if (retried) renameSync(ledger, ledger + ".archive-0000000000000001");
      writeFileSync(ledger, "foreign\n", { flag: "a" });
      return () => true;
    };
    const consumeLocked = () => assert.fail("consumed stale approval");
    const answer = publishReceipt({ ...request, output, prepareTarget, retried, consumeLocked });
    assert.equal(answer, retried ? "held" : "changed");
    assertLocks(false);
    assert.equal(read(), "old");
    assert.deepEqual(staged(), []);
  }
  assert.equal(publishReceipt({ ...request, output, prepareTarget: () => () => false }), "changed");
  assert.throws(
    () =>
      publishReceipt({
        ...request,
        output,
        validateEffect: () => {
          throw new Error("assets changed");
        },
      }),
    new Error("assets changed"),
  );
  assert.equal(read(), "old");
  assert.deepEqual(staged(), []);
  assertLocks(false);
});
