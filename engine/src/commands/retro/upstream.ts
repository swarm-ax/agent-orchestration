import { closeSync, mkdirSync } from "node:fs";

import {
  guarded,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import type { CommandResult } from "../shared/result.ts";
import { parseUpstream, requestOf } from "./args.ts";
import { readLedger } from "./ledger.ts";
import { acquire, findLocker, type Locker } from "./lock.ts";
import { quietSpot, type Spot } from "./quiet.ts";
import { decide, type Request } from "./route.ts";

type Vars = Readonly<Record<string, string | undefined>>;

const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
const CHANGED = "action: the ledger changed during the check; rerun retro-check";

const decided = (spot: Spot, request: Request, vars: Vars): CommandResult => {
  const outcome = decide(readLedger(spot.ledger), request, vars);
  return handled(outcome.code, outcome.lines);
};

/** Under the lock: a read error is an access problem; anything else means the ledger moved on. */
function decidedAgain(spot: Spot, request: Request, vars: Vars): CommandResult {
  try {
    return decided(spot, request, vars);
  } catch (error) {
    return handled(1, [(error as NodeJS.ErrnoException).code === undefined ? CHANGED : RESTORE]);
  }
}

function writeThenDecide(spot: Spot, request: Request, vars: Vars, locker: Locker): CommandResult {
  try {
    mkdirSync(spot.dir, { recursive: true });
    const fd = acquire(spot.lock, locker);
    try {
      return decidedAgain(spot, request, vars);
    } finally {
      closeSync(fd);
    }
  } catch {
    return handled(1, [RESTORE]);
  }
}

/**
 * `orch.py retro-check --upstream` in a sandbox without assets, plans, checkout policy or split
 * ledger. The oracle creates the retro lock before it reads the ledger, so the decision is made
 * once before the first write (where anything unusual defers) and again under the lock; a
 * failure after the first write is the oracle's own "restore access" refusal.
 */
export function runUpstream(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => {
    const flags = parseUpstream(argv);
    const spot = quietSpot(env);
    const request = requestOf(flags);
    const vars = env.env ?? {};
    const locker = findLocker(vars);
    decided(spot, request, vars);
    return writeThenDecide(spot, request, vars, locker);
  });
}
