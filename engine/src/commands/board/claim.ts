import { lstatSync } from "node:fs";
import { join } from "node:path";

import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import type { Parsed } from "./args.ts";
import { report } from "./evaluation.ts";
import type { Rows } from "./input.ts";
import type { BoardEnv } from "./sandbox.ts";
import { writeAtomic } from "./snapshot.ts";
import { checkCaller, clock, failed, nextState, RESTORE, STATE } from "./state.ts";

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
): SelectionResult {
  const vars = env.env ?? process.env;
  checkCaller(vars, parsed);
  const when = clock(parsed, vars);
  const lines = report(env, parsed, pdir, names, input, when);
  const state = join(pdir, STATE);
  const lock = state + ".lock.sqlite";
  try {
    nextState(state, when);
  } catch {
    deferNow("conversation state needs Python");
  }
  let held: ReturnType<typeof holdLockDb>;
  try {
    held = holdLockDb(lock);
  } catch {
    const found = lstatSync(lock, { throwIfNoEntry: false });
    if (found !== undefined && !found.isFile()) return deferNow("lock path is not a regular file");
    return failed(RESTORE);
  }
  try {
    if (!writeAtomic(state, nextState(state, when))) return failed(RESTORE);
  } catch {
    return failed(RESTORE);
  } finally {
    held.release();
  }
  return handled(0, lines);
}
