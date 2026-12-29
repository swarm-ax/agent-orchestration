import { lstatSync, realpathSync } from "node:fs";

import { LandingLockUnusable } from "../commands/landing/forge/node-locks.ts";
import { gatesLockPath } from "../commands/landing/forge/state-files.ts";
import { createReadJournal } from "../commands/review/entry-e1.ts";
import { boundedLock } from "../commands/review/reviews-lock.ts";
import { ledgerOf, requireNoPendingGate } from "./record-state.ts";
import type { SelectHost } from "./select-host.ts";
export type { SelectHost };
import { deferNow } from "./types.ts";

/** `_GATE_RECORD_WARNING` in `orch_gate_state.py`. */
export const GATE_RECORD_WARNING =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index";

/** Runs `work` under `gates.json.lock.sqlite` when a gate index exists. If the lock file is
 * unusable (`LandingLockUnusable`), matches `gate.passed()` by running `work` and signaling the warning. */
export function withGatesLock<T>(
  index: string | undefined,
  work: () => T,
): { value: T; gateWarning: boolean } {
  if (index === undefined) return { value: work(), gateWarning: false };
  const state = { ran: false };
  try {
    const value = boundedLock(30).lock(gatesLockPath(index), () => {
      state.ran = true;
      return work();
    });
    return { value, gateWarning: false };
  } catch (error) {
    if (state.ran || !(error instanceof LandingLockUnusable)) throw error;
    return { value: work(), gateWarning: true };
  }
}

// A successful plan selection enters gate.passed even without a receipt. Check before
// creating the SQLite lock, then recheck under it. No ranking may defer after this point.
export function planGate(
  host: SelectHost,
  ref: string,
  repo: string,
  wholeSnapshot = false,
): () => boolean {
  const ledger = ledgerOf(host);
  const index = ledger + ".gates.json";
  const journal = wholeSnapshot ? host.journal : createReadJournal();
  const verify = () => {
    if (!journal.verify()) deferNow("the plan gate index changed");
  };
  if (lstatSync(index, { throwIfNoEntry: false }) === undefined) {
    journal.readFile(index);
    return () => (verify(), false);
  }
  if (realpathSync.native(ledger) !== ledger) deferNow("redirected plan ledger");
  requireNoPendingGate(journal, ledger, ref, () => repo);
  return () =>
    withGatesLock(index, () => {
      verify();
      return true;
    }).gateWarning;
}
