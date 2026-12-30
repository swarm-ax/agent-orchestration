import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { handled, type RetroCommandResult, type RetroEnv } from "../../commands-retro/types.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { parseUpstream, requestOf } from "./args.ts";
import {
  requireRetroEnv,
  resolveAssets,
  requirePlainAssets,
  requirePlainPolicy,
} from "./deferred-guards.ts";
import { requireCleanArchives, readLedger } from "./ledger.ts";
import { checkRetroLock } from "./refusal.ts";
import { decide } from "./route.ts";

const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
const CHANGED = "action: the ledger changed during the check; rerun retro-check";
const UPSTREAM_EVENTS = new Set(["retro", "filing", "retro-upstream", "dispatch-exempt"]);

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, i) => name === right[i]);
}

export function runDeferredUpstream(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const flags = parseUpstream(argv);
  requireRetroEnv(env.env);
  const request = requestOf(flags);
  const assetsPath = resolveAssets(env);
  requirePlainAssets(assetsPath, request.repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  const dir = dirname(assetsPath);
  const ledger = join(dir, "ledger.jsonl");
  const archivesBefore = requireCleanArchives(ledger, UPSTREAM_EVENTS);
  const vars = env.env ?? {};
  const before = readLedger(ledger);
  const lockPath = ledger + ".retro.lock.sqlite";
  checkRetroLock(lockPath);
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
      if (!sameNames(requireCleanArchives(ledger, UPSTREAM_EVENTS), archivesBefore))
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
