// The state file of the single snapshot tick (`tick-single.ts`), written under Python's lock.
import { deferNow } from "../selection/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import type { Parsed } from "./args.ts";
import { isMap } from "./listing.ts";
import { readJson } from "./read.ts";
import { absent, type BoardEnv } from "./sandbox.ts";
import { writeAtomic } from "./snapshot.ts";
import { clock } from "./state.ts";
import { isNonRegularFile } from "./tick-quality.ts";
import type { Thread } from "./tick-single-inputs.ts";

type State = { ts: string; quiet: number; active: string[] };

const quoted = (pairs: readonly string[][]): string =>
  `[${pairs.map((pair) => `[${pair.map((v) => JSON.stringify(v)).join(", ")}]`).join(", ")}]`;

/**
 * The state found under the lock: a tick of the same members that finished while this one waited.
 * Anything else is Python's exit 1.
 */
function concurrent(path: string, members: string): State | undefined {
  if (absent(path)) return undefined;
  const data = readJson(path);
  const value = isMap(data) ? data : {};
  const { ts, quiet, active } = value as Partial<State>;
  if (
    Object.keys(value).sort().join() !== "active,members,quiet,ts" ||
    JSON.stringify((value as { members?: unknown }).members) !== members ||
    typeof ts !== "string" ||
    !(Math.abs(Date.now() - Date.parse(ts)) < 60_000) ||
    typeof quiet !== "number" ||
    !Array.isArray(active) ||
    !active.every((key) => typeof key === "string")
  )
    throw new Error("unexpected tick state");
  return { ts, quiet, active };
}

export type Quiet = { crossed: boolean; quiet: number };

/** `_observe_tick`'s state write under the permanent lock; `undefined` is Python's exit 1. */
function writeState(
  statePath: string,
  members: readonly string[][],
  ready: string | undefined,
  stamp: string,
): Quiet | undefined {
  const lock = statePath + ".lock.sqlite";
  let locked: ReturnType<typeof holdLockDb>;
  try {
    locked = holdLockDb(lock);
  } catch {
    if (isNonRegularFile(lock)) return deferNow("lock path is not a regular file");
    return undefined;
  }
  try {
    const previous = concurrent(statePath, JSON.stringify(members));
    const active = ready === undefined ? [] : [ready];
    const crossed = active.some((key) => previous?.active.includes(key) !== true);
    const quiet = crossed ? 0 : (previous?.quiet ?? 1);
    const ts = crossed || previous === undefined ? stamp : previous.ts;
    const text = `{"ts": ${JSON.stringify(ts)}, "members": ${quoted(members)}, "quiet": ${quiet}, "active": ${JSON.stringify(active)}}\n`;
    return writeAtomic(statePath, text) ? { crossed, quiet } : undefined;
  } catch {
    return undefined;
  } finally {
    locked.release();
  }
}

/** `get_now`, then the state write: the lines' inputs, or `undefined` for Python's exit 1. */
export function record(
  env: BoardEnv,
  parsed: Parsed,
  statePath: string,
  threads: readonly Thread[],
  ready: string | undefined,
): Quiet | undefined {
  const when = clock(parsed, env.env ?? process.env);
  const members = threads
    .map((t): string[] => [t.id, t.ref])
    .sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : 1));
  return writeState(statePath, members, ready, when.stamp);
}
