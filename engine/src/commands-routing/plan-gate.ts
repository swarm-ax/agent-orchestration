import { realpathSync, statSync } from "node:fs";

import { gatesLockPath } from "../commands/landing/forge/state-files.ts";
import { boundedLock } from "../commands/review/reviews-lock.ts";
import { ledgerOf, requireNoPendingGate } from "./record-state.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

// A successful plan selection enters gate.passed even without a receipt. Check before
// creating the SQLite lock, then recheck under it. No ranking may defer after this point.
export function planGate(host: SelectHost, ref: string, repo: string): () => void {
  const ledger = ledgerOf(host);
  const index = ledger + ".gates.json";
  if (!statSync(index, { throwIfNoEntry: false })) return () => undefined;
  if (realpathSync.native(ledger) !== ledger) deferNow("redirected plan ledger");
  const check = () => requireNoPendingGate(ledger, ref, () => repo, true);
  check();
  return () => {
    boundedLock(30).lock(gatesLockPath(index), () => {
      check();
      return true;
    });
  };
}
