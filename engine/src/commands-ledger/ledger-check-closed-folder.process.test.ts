// `ledger-check` in a ledger folder this user may not list or enter: a clean hand-over.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { LEDGER_LOCK } from "../commands/ledger/store.ts";
import { holdLockDb } from "../commands/shared/lock-db.ts";
import { runLedgerCommand } from "./entry.ts";

for (const [mode, reason] of [
  [0o300, "the ledger folder cannot be listed"],
  [0o100, "the ledger folder cannot be listed"],
  [0, "ledger lock needs Python"],
] as const)
  await test(
    `ledger-check defers in a ledger folder with mode ${mode.toString(8)}`,
    {
      skip: process.getuid?.() === 0,
    },
    () => {
      const home = mkdtempSync(join(tmpdir(), "retro-folder-"));
      try {
        writeFileSync(join(home, "ledger.jsonl"), "");
        holdLockDb(join(home, `ledger.jsonl${LEDGER_LOCK}`)).release();
        chmodSync(home, mode);
        const env = { ...process.env, HOME: home };
        const input = { cwd: tmpdir(), assetsPath: join(home, "assets.yaml"), env };
        assert.deepEqual(runLedgerCommand("ledger-check", [], input), { status: "defer", reason });
      } finally {
        chmodSync(home, 0o700);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
