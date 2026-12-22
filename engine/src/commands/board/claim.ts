import { closeSync, lstatSync } from "node:fs";
import { join } from "node:path";

import { acquire, findLocker } from "../retro/lock.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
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
  const lock = state + ".lock";
  try {
    nextState(state, when);
  } catch {
    deferNow("conversation state needs Python");
  }
  const locker = findLocker(vars);
  let held: number;
  try {
    held = acquire(lock, locker);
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
    try {
      closeSync(held);
    } catch {
      // The lock goes with the process.
    }
  }
  return handled(0, lines);
}
