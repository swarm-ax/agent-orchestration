import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { flagText } from "../../commands-retro/argv.ts";
import {
  deferNow,
  guarded,
  handled,
  refuse,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { markLock } from "../../slice-router/wrote.ts";
import { holdLockDb, unsafeLock } from "../shared/lock-db.ts";
import { parseUpstream, requestOf, upstreamEnv } from "./args.ts";
import { upstreamLedger } from "./quiet.ts";
import { decide, trackingRepoKey } from "./route.ts";

const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
const CHANGED = "action: the ledger changed during the check; rerun retro-check";

function underLock(
  ledger: string,
  path: string,
  answer: () => ReturnType<typeof decide>,
): RetroCommandResult {
  markLock();
  try {
    mkdirSync(dirname(ledger), { recursive: true });
    const lock = holdLockDb(path);
    try {
      const outcome = answer();
      return handled(outcome.code, outcome.lines);
    } catch (error) {
      return handled(1, [(error as NodeJS.ErrnoException).code === undefined ? CHANGED : RESTORE]);
    } finally {
      lock.release();
    }
  } catch {
    return handled(1, [RESTORE]);
  }
}

export function runUpstream(argv: readonly string[], input: RetroEnv): RetroCommandResult {
  return guarded(() => {
    const flags = parseUpstream(argv);
    const request = requestOf(flags);
    const env = upstreamEnv(flags, input);
    const ledger = upstreamLedger(env, request.repo, trackingRepoKey(request.upstream));
    if (flagText(flags, "--signature") !== undefined)
      refuse("use --dispatch ITEM with --signature");
    const path = ledger + ".retro.lock.sqlite";
    if (unsafeLock(path)) deferNow("Python names an unsafe lock sidecar");
    const wall = Date.now();
    const vars = env.env ?? {};
    const answer = () => decide(ledger, request, vars, wall);
    // Only a modeled answer may create the permanent lock. Re-read after taking it, since another
    // writer may have rotated the ledger or recorded an issue while we waited.
    answer();
    return underLock(ledger, path, answer);
  });
}
