import { accessSync, constants, lstatSync } from "node:fs";
import { dirname } from "node:path";

import { assetsLockPath } from "../commands/assets/lock.ts";
import { deferOnUnsafeSidecars } from "../commands/landing/forge/node-locks.ts";
import { gatesLockPath } from "../commands/landing/forge/state-files.ts";
import { requirePlainLock } from "../commands/ledger/lock-probe.ts";
import { appendPreflight, LEDGER_LOCK, resolveLedgerDir } from "../commands/ledger/store.ts";
import { deferNow } from "./types.ts";

export function checkGateWrite(real: string, index: string): void {
  appendPreflight(real);
  for (const lock of [gatesLockPath(index), real + LEDGER_LOCK]) {
    if (lstatSync(lock, { throwIfNoEntry: false }) !== undefined) requirePlainLock(lock);
    else deferOnUnsafeSidecars(lock);
  }
}

export function checkAssetsWrite(realAssets: string): void {
  const { realDir, missing } = resolveLedgerDir(dirname(realAssets));
  if (!missing) {
    try {
      accessSync(realDir, constants.W_OK | constants.X_OK);
    } catch {
      deferNow("assets folder is not writable");
    }
  }
  const lock = assetsLockPath(realAssets);
  if (lstatSync(lock, { throwIfNoEntry: false }) !== undefined) requirePlainLock(lock);
  else deferOnUnsafeSidecars(lock);
}
