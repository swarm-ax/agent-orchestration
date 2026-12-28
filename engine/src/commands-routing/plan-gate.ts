import { realpathSync } from "node:fs";

import { gatesLockPath } from "../commands/landing/forge/state-files.ts";
import { createReadJournal } from "../commands/review/entry-e1.ts";
import { boundedLock } from "../commands/review/reviews-lock.ts";
import { ledgerOf, requireNoPendingGate } from "./record-state.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

// A successful plan selection enters gate.passed even without a receipt. Check before
// creating the SQLite lock, then recheck under it. No ranking may defer after this point.
export function planGate(host: SelectHost, ref: string, repo: string): () => void {
  const ledger = ledgerOf(host);
  const index = ledger + ".gates.json";
  const journal = createReadJournal();
  const verify = () => {
    if (!journal.verify()) deferNow("the plan gate index changed");
  };
  if (journal.readFile(index).kind === "absent") return verify;
  if (realpathSync.native(ledger) !== ledger) deferNow("redirected plan ledger");
  requireNoPendingGate(journal, ledger, ref, () => repo);
  return () => {
    boundedLock(30).lock(gatesLockPath(index), () => {
      verify();
      return true;
    });
  };
}

/** Acquires the gates lock after a recorded selection when a gate index exists, matching `gate.passed()`. */
export function lockGatesIndex(index: string): void {
  boundedLock(30).lock(gatesLockPath(index), () => true);
}
