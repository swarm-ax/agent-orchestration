import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  deferNow,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";
import { parseUpstream, requestOf } from "./args.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { requireCleanArchives, resolveAssets } from "./deferred.ts";
import { readLedger } from "./ledger.ts";
import { decide } from "./route.ts";

const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
const CHANGED = "action: the ledger changed during the check; rerun retro-check";
const UPSTREAM_EVENTS = new Set(["retro", "filing", "retro-upstream", "dispatch-exempt"]);

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, i) => name === right[i]);
}

export function runDeferredUpstream(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const flags = parseUpstream(argv);
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
  const request = requestOf(flags);
  const assetsPath = resolveAssets(env);
  if (isAbsent(assetsPath)) deferNow("assets absent");
  requirePlainAssets(assetsPath, request.repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  const dir = dirname(assetsPath);
  const archivesBefore = requireCleanArchives(dir, UPSTREAM_EVENTS);
  const ledger = join(dir, "ledger.jsonl");
  const vars = env.env ?? {};
  const before = readLedger(ledger);
  if (before === undefined) deferNow("ledger absent");
  decide(before, request, vars);
  let lock: ReturnType<typeof holdLockDb>;
  try {
    mkdirSync(dir, { recursive: true });
    lock = holdLockDb(realPathOf(ledger) + ".retro.lock.sqlite");
  } catch {
    return handled(1, [RESTORE]);
  }
  try {
    if (!sameNames(requireCleanArchives(dir, UPSTREAM_EVENTS), archivesBefore))
      deferNow("ledger rotated under lock");
    let outcome: ReturnType<typeof decide>;
    try {
      outcome = decide(readLedger(ledger), request, vars);
    } catch (error) {
      return handled(1, [(error as NodeJS.ErrnoException).code === undefined ? CHANGED : RESTORE]);
    }
    return handled(outcome.code, outcome.lines);
  } finally {
    lock.release();
  }
}
