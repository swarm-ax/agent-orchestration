import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { receiptEntries } from "./receipt-rows.ts";

await test("receiptEntries filters by run_id while streaming and keeps JSON-escaped matches", () => {
  const dir = mkdtempSync(join(tmpdir(), "receipt-rows-"));
  try {
    const ledger = join(dir, "ledger.jsonl");
    const rows = [
      { event: "select-receipt", run_id: "old-1", ref: "x" },
      { event: "select", run_id: "old-1", worker_run: "w-1" },
      { event: "select-receipt", run_id: "sel-1", ref: "x" },
      { event: "select", run_id: "sel-1", worker_run: "w-2" },
      { event: "select-receipt", run_id: "sel-10", ref: "x" },
    ];
    const escaped = '{"event":"select","run_id":"\\u0073el-1","worker_run":"w-esc"}\n';
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join("") + escaped);

    const matched = receiptEntries(ledger, "sel-1");
    assert.equal(matched.length, 3);
    assert.deepEqual(
      matched.map((entry) => [entry.row.event, entry.row.run_id, entry.row.worker_run ?? null]),
      [
        ["select-receipt", "sel-1", null],
        ["select", "sel-1", "w-2"],
        ["select", "sel-1", "w-esc"],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
