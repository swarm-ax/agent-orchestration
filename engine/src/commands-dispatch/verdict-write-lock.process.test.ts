import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ReadJournal } from "../commands/review/entry-e1.ts";
import { runDispatchCheck } from "./entry.ts";
import { flags, lines, receipt, sandbox } from "./verdict-harness.process.test.ts";

void test("dispatch-check verifies the journal once inside the reviews lock before binding", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verdict-write-lock-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const box = sandbox({ name: "bind once", ledger: lines(receipt()) }, root);
  const verify = t.mock.method(ReadJournal.prototype, "verifySnapshot");
  let atLock: number | undefined;
  const result = runDispatchCheck(
    flags(),
    { cwd: box.cwd, assetsPath: join(box.home, "assets.yaml"), repoRoot: box.work, env: box.env },
    {
      insideLock() {
        assert.equal(atLock, undefined, "a single successful attempt");
        atLock = verify.mock.callCount();
      },
    },
  );
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.ok(atLock !== undefined);
  assert.equal(verify.mock.callCount() - atLock, 1);
  const ledger = readFileSync(join(box.home, "ledger.jsonl"), "utf8");
  assert.ok(ledger.includes('"event":"select"'));
});
