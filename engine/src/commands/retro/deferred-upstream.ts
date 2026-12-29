import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  deferNow,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { parseUpstream, requestOf, upstreamEnv } from "./args.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { requireCleanArchives, resolveAssets } from "./deferred.ts";
import { readLedger } from "./ledger.ts";
import { upstreamLock } from "./quiet.ts";
import { decide, trackingRepo } from "./route.ts";

const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
const CHANGED = "action: the ledger changed during the check; rerun retro-check";
const UPSTREAM_EVENTS = new Set(["retro", "filing", "retro-upstream", "dispatch-exempt"]);

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, i) => name === right[i]);
}

export function runDeferredUpstream(argv: readonly string[], input: RetroEnv): RetroCommandResult {
  const flags = parseUpstream(argv);
  const env = upstreamEnv(flags, input);
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
  const request = requestOf(flags);
  const assetsPath = resolveAssets(env);
  requirePlainAssets(assetsPath, [request.repo, trackingRepo(request.upstream) ?? request.repo]);
  requirePlainPolicy(resolve(env.cwd), env.env);
  const dir = dirname(assetsPath);
  const archivesBefore = requireCleanArchives(dir, UPSTREAM_EVENTS);
  const ledger = join(dir, "ledger.jsonl");
  const vars = env.env ?? {};
  const before = readLedger(ledger);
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
      if (!sameNames(requireCleanArchives(dir, UPSTREAM_EVENTS), archivesBefore))
        return handled(1, [CHANGED]);
      outcome = decide(readLedger(ledger), request, vars);
    } catch (error) {
      return handled(1, [(error as NodeJS.ErrnoException).code === undefined ? CHANGED : RESTORE]);
    }
    return handled(outcome.code, outcome.lines);
  } finally {
    lock.release();
  }
}
