import { refuse } from "../../commands-retro/types.ts";
import { LEDGER_LOCK } from "../ledger/store.ts";
import { deferOnUnsafeLock } from "../shared/lock-db.ts";

export function checkRetroLock(path: string): void {
  try {
    deferOnUnsafeLock(path);
  } catch {
    refuse(
      "restore access to a safe retro lock database and retry",
      "unsafe or unreadable retro lock",
    );
  }
}

export function checkRetroWriteLocks(ledger: string): void {
  checkRetroLock(ledger + LEDGER_LOCK);
  checkRetroLock(ledger + ".retro.lock.sqlite");
}
