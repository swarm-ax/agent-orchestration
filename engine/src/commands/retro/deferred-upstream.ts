import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  deferNow,
  deferralReason,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { parseUpstream, requestOf } from "./args.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { resolveAssets } from "./deferred.ts";
import { reportRows } from "./ledger.ts";
import { upstreamLock } from "./quiet.ts";
import { decide, ROUTE_EVENTS } from "./route.ts";

const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
const CHANGED = "action: the ledger changed during the check; rerun retro-check";
export function runDeferredUpstream(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const flags = parseUpstream(argv);
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
  const request = requestOf(flags);
  const assetsPath = resolveAssets(env);
  requirePlainAssets(assetsPath, request.repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  const dir = dirname(assetsPath);
  const ledger = join(dir, "ledger.jsonl");
  const vars = env.env ?? {};
  const before = reportRows(ledger, ROUTE_EVENTS);
  const lockPath = upstreamLock(env, assetsPath, ledger);
  decide(before, request, vars);
  let lock: ReturnType<typeof holdLockDb>;
  try {
    mkdirSync(dir, { recursive: true });
    lock = holdLockDb(lockPath);
  } catch {
    return handled(1, [RESTORE]);
  }
  try {
    let outcome: ReturnType<typeof decide>;
    try {
      outcome = decide(reportRows(ledger, ROUTE_EVENTS), request, vars);
    } catch (error) {
      // A row that needs Python's decoder: nothing but the lock is written, so hand over.
      if (deferralReason(error) !== undefined) throw error;
      return handled(1, [(error as NodeJS.ErrnoException).code === undefined ? CHANGED : RESTORE]);
    }
    return handled(outcome.code, outcome.lines);
  } finally {
    lock.release();
  }
}
