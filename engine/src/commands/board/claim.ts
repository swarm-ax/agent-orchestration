import { lstatSync } from "node:fs";
import { join } from "node:path";

import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import type { Parsed } from "./args.ts";
import { report } from "./evaluation.ts";
import type { Rows } from "./input.ts";
import type { BoardEnv } from "./sandbox.ts";
import { writeAtomic } from "./snapshot.ts";
import { clock, failed, nextState, RESTORE, STATE, type TickHost } from "./state.ts";

/**
 * `_batch_tick` over a plans folder: the report, then the claim lock and the rewrite of the claim
 * state (the days still claimed today). Everything is decided before the lock file exists; from
 * there on a failure is the oracle's own exit 1, never a deferral.
 */
export function claim(
  env: BoardEnv,
  parsed: Parsed,
  pdir: string,
  names: readonly string[],
  input: Rows,
  host: TickHost,
): SelectionResult {
  const when = clock(parsed, env.env ?? process.env);
  const lines = report(env, parsed, pdir, names, input, when, host);
  const state = join(pdir, STATE);
  const lock = state + ".lock.sqlite";
  let ahead: ReturnType<typeof nextState>;
  try {
    ahead = nextState(state, when);
  } catch {
    deferNow("conversation state needs Python");
  }
  // Decided on the state read before the lock. If another tick on a later day (past UTC midnight)
  // or a manual reset rewrites it in between, the claim under the lock can take stalled blocks
  // this check did not see, and Python's quality rows for them are not written.
  if (host.quality && ahead.stalled)
    deferNow("stalled claims with the usage ledger on need Python");
  let held: ReturnType<typeof holdLockDb>;
  try {
    held = holdLockDb(lock);
  } catch {
    const found = lstatSync(lock, { throwIfNoEntry: false });
    if (found !== undefined && !found.isFile()) return deferNow("lock path is not a regular file");
    return failed(RESTORE);
  }
  try {
    if (!writeAtomic(state, nextState(state, when).text)) return failed(RESTORE);
  } catch {
    return failed(RESTORE);
  } finally {
    held.release();
  }
  return handled(0, lines);
}
