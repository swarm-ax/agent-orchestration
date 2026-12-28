// The state file of the single snapshot tick (`tick-single.ts`), written under Python's lock.
import { deferNow } from "../selection/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import type { Parsed } from "./args.ts";
import type { BoardEnv } from "./sandbox.ts";
import { writeAtomic } from "./snapshot.ts";
import { clock } from "./state.ts";
import { isNonRegularFile } from "./tick-quality.ts";
import type { Thread } from "./tick-single-inputs.ts";

/** What the state and the output come from. */
export type Seen = {
  threads: readonly Thread[];
  holds: readonly string[];
  ready: string | undefined;
};

const quoted = (pairs: readonly string[][]): string =>
  `[${pairs.map((pair) => `[${pair.map((v) => JSON.stringify(v)).join(", ")}]`).join(", ")}]`;

/**
 * `get_now`, then `_observe_tick`'s first state write under the permanent lock, from what `read`
 * finds there; a deferral from `read` releases the lock with nothing written. `undefined` is
 * Python's exit 1.
 */
export function record(
  env: BoardEnv,
  parsed: Parsed,
  statePath: string,
  read: () => Seen,
): Seen | undefined {
  const when = clock(parsed, env.env ?? process.env);
  const lock = statePath + ".lock.sqlite";
  let locked: ReturnType<typeof holdLockDb>;
  try {
    locked = holdLockDb(lock);
  } catch {
    if (isNonRegularFile(lock)) return deferNow("lock path is not a regular file");
    return undefined;
  }
  try {
    const seen = read();
    const members = seen.threads
      .map((t): string[] => [t.id, t.ref])
      .sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : 1));
    // No earlier state: a ready key is a crossing, else this is the first quiet tick.
    const active = seen.ready === undefined ? [] : [seen.ready];
    const quiet = active.length > 0 ? 0 : 1;
    const text = `{"ts": ${JSON.stringify(when.stamp)}, "members": ${quoted(members)}, "quiet": ${quiet}, "active": ${JSON.stringify(active)}}\n`;
    return writeAtomic(statePath, text) ? seen : undefined;
  } finally {
    locked.release();
  }
}
