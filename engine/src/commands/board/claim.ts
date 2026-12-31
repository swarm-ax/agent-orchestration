import { join } from "node:path";

import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import type { Parsed } from "./args.ts";
import { activeWorkerIds, report } from "./evaluation.ts";

export { activeWorkerIds };
import type { Rows } from "./input.ts";
import type { BoardEnv } from "./sandbox.ts";
import { writeAtomic } from "./snapshot.ts";
import {
  failed,
  nextState,
  RESTORE,
  STATE,
  StateError,
  type TickHost,
  type Time,
} from "./state.ts";
import {
  appendQualityClaims,
  isNonRegularFile,
  prepareQualityClaims,
  QUALITY_CLAIM_WARNING,
  type QualityPlan,
} from "./tick-quality.ts";

/**
 * `_batch_tick` over a plans folder: the report, then the claim lock and the rewrite of the claim
 * state (the days still claimed today). Everything that may defer is decided before the lock file
 * exists; from there on a failure is the oracle's own exit 1 or warning note, never a deferral.
 */
export function claim(
  env: BoardEnv,
  parsed: Parsed,
  pdir: string,
  names: readonly string[],
  input: Rows,
  host: TickHost,
  when: Time,
): SelectionResult {
  const state = join(pdir, STATE);
  const labels = new Map<string, string>();
  let ahead: ReturnType<typeof nextState> | undefined;
  let qualityPlan: QualityPlan | undefined;
  const checkAhead = (hasStalled: boolean): void => {
    try {
      ahead = nextState(state, when);
    } catch {
      deferNow("conversation state needs Python");
    }
    if (host.quality && (ahead.stalled || hasStalled)) {
      qualityPlan = prepareQualityClaims(env, host, state);
    }
  };
  const lines = report(env, parsed, pdir, names, input, when, host, checkAhead, labels);
  const lock = state + ".lock.sqlite";
  if (ahead === undefined) checkAhead(true);
  let held: ReturnType<typeof holdLockDb>;
  try {
    held = holdLockDb(lock);
  } catch {
    if (isNonRegularFile(lock)) return deferNow("lock path is not a regular file");
    return failed(RESTORE);
  }
  let next: ReturnType<typeof nextState>;
  try {
    try {
      next = nextState(state, when);
      when.beforeWrite?.();
    } catch (error) {
      if (error instanceof StateError) return failed(RESTORE);
      throw error;
    }
    try {
      if (!writeAtomic(state, next.text)) return failed(RESTORE);
    } catch {
      return failed(RESTORE);
    }
  } finally {
    held.release();
  }
  let warning: string | undefined;
  if (host.quality && next.stalled) {
    warning =
      qualityPlan === undefined
        ? QUALITY_CLAIM_WARNING
        : appendQualityClaims(qualityPlan, next.selected, labels, when);
  }
  if (warning !== undefined) lines.unshift("note: " + warning);
  when.afterClaim?.(lines);
  return handled(0, lines);
}
