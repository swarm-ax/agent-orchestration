// The one check of the append that no sequential call reaches: a gate recorded between the first
// read of the gate index and the lock.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { createReadJournal } from "../commands/review/entry-e1.ts";
import { reviewsLockBudget } from "../commands/review/reviews-lock.ts";
import { requireNoPendingGate } from "./record-state.ts";
import { append } from "./record-write.ts";

await test("a newly created gate index invalidates admission, before the row", () => {
  const home = mkdtempSync(join(tmpdir(), "record-write-"));
  try {
    const [ledger, assetsPath] = [join(home, "ledger.jsonl"), join(home, "assets.yaml")];
    writeFileSync(ledger, "");
    writeFileSync(assetsPath, "version: 1\n");
    const journal = createReadJournal();
    journal.scanLedger(ledger, (view) => [...view.readActiveChunks()]);
    requireNoPendingGate(journal, ledger, "item", () => "repo");
    const hooks = { beforeLock: () => writeFileSync(ledger + ".gates.json", "{}") };
    const locks = reviewsLockBudget({});
    const target = { ledger, assetsPath, assets: new Map(), journal, locks, hooks };
    const env = { HOME: home, XDG_STATE_HOME: home, AO_HOST_ID: "h", PATH: process.env.PATH };
    const row = { event: "select-receipt" };
    assert.throws(() => append({ ...target, env }, row, "run-1"), {
      message: "the host changed meanwhile",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
