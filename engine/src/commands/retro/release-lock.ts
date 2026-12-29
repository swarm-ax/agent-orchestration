import { lstatSync } from "node:fs";
import { dirname } from "node:path";

import { markLock } from "../../slice-router/wrote.ts";
import { ensureDirs } from "../ledger/host-dir.ts";
import { holdingLockDb } from "../shared/lock-db.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import { checkRetroLockCreatable } from "./locate.ts";

const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
const CHANGED = "action: the ledger changed during the check; rerun retro-check";

export type ReleaseDecision = { code: number; lines: string[]; write?: () => void };

export function underReleaseLock(ledger: string, decide: () => ReleaseDecision): CommandResult {
  let path = ledger + ".retro.lock.sqlite";
  const initial = lstatSync(path, { throwIfNoEntry: false });
  if (initial === undefined || initial.size === 0) {
    path = checkRetroLockCreatable(ledger);
    decide();
  }
  const effect = { happened: false };
  const onEffect = (): void => {
    effect.happened = true;
  };
  const release = (): CommandResult => {
    let decision: ReleaseDecision;
    try {
      decision = decide();
    } catch (error) {
      if (!effect.happened) throw error;
      return handled(1, [CHANGED]);
    }
    try {
      decision.write?.();
    } catch {
      return handled(1, [RESTORE]);
    }
    return handled(decision.code, decision.lines);
  };
  try {
    if (initial === undefined) {
      markLock();
      ensureDirs(dirname(path), 0o777, onEffect);
    }
    return holdingLockDb(path, release, onEffect);
  } catch (error) {
    if (!effect.happened) throw error;
    return handled(1, [RESTORE]);
  }
}
