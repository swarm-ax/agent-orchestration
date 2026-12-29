import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "../commands-ledger/entry.ts";
import { loadSelectLedger } from "../commands-routing/select-ledger.ts";
import { appendLine, ROTATE_BYTES } from "../commands/ledger/store.ts";
import { createReadJournal } from "../commands/review/read-journal.ts";
import { assertHandled, context, paths, sandbox } from "./concurrency-recovery-fixture.fixture.ts";
import { appendDedup, row } from "./concurrency-recovery-writer.test.ts";

await test("selection reads the canonical active ledger after a stale legacy cache arrives", (t) => {
  const root = sandbox(t);
  const { ledger } = paths(root);
  const cache = ledger + ".selection-cache.json";
  const staged = join(root, "staged");
  const readRefs = () =>
    loadSelectLedger(ledger, context(root).env, createReadJournal()).rows.map((entry) => entry.ref);
  assert.ok(appendDedup(ledger, "before"));
  assert.deepEqual(readRefs(), ["before"]);
  // The selection loader reads active rows in scanLedger. Its cache writer only persists
  // archive summaries in saveArchiveCache; TS does not replace this legacy JSON sidecar.
  assert.equal(fs.existsSync(cache), false);
  const old = JSON.stringify({ rows: [row("before")] });
  fs.writeFileSync(staged, old);
  assert.ok(appendDedup(ledger, "after"));
  fs.renameSync(staged, cache);
  assert.deepEqual(readRefs(), ["before", "after"]);
  assert.equal(fs.readFileSync(cache, "utf8"), old);
});

await test("history compare defers on a legacy compare cache and reads the ledger with cache off", (t) => {
  const root = sandbox(t);
  const { ledger } = paths(root);
  const cache = ledger + ".compare-cache.json";
  const staged = join(root, "staged");
  const ctx = context(root);
  const args = ["--compare", "model-a,model-b", "--now", "2026-11-21T00:00:00Z"];
  assert.ok(appendDedup(ledger, "before"));
  const cold = runLedgerCommand("history", args, ctx);
  assertHandled(cold);
  assert.equal(fs.existsSync(cache), false);
  const old = JSON.stringify({ rows: [row("before")] });
  fs.writeFileSync(staged, old);
  const after = { ...row("after"), event: "complete", outcome: "ok" };
  appendLine(ledger, JSON.stringify(after) + "\n", false, undefined, undefined, ROTATE_BYTES);
  fs.renameSync(staged, cache);
  // compareView calls requireColdCache, which defers on this sidecar when caching is enabled.
  // With caching off, compareEvidence scans ledgerLines without reading or writing the sidecar.
  assert.deepEqual(runLedgerCommand("history", args, ctx), {
    status: "defer",
    reason: "compare cache needs Python",
  });
  const fresh = runLedgerCommand("history", args, {
    ...ctx,
    env: { ...ctx.env, AO_LEDGER_CACHE: "0" },
  });
  assertHandled(fresh);
  assert.ok(fresh.status === "handled" && cold.status === "handled");
  assert.ok(cold.stdout.endsWith("ok: 0 stratum/strata\n"), cold.stdout);
  assert.ok(fresh.stdout.endsWith("ok: 1 stratum/strata\n"), fresh.stdout);
  assert.equal(fs.readFileSync(cache, "utf8"), old);
});
