/**
 * `orch.py log --event retro --repo R --phase start [--if-due [--closed-issue REF]]`
 * (`_log_non_attempt` and `_log_retro_marker`). The retro lock is taken as Python takes it, before
 * the ledger's write lock; the ledger is judged once without it, so a defer on its contents creates
 * no lock file, and again under it. An unsafe write lock is found with the retro lock already made,
 * as Python makes it. Closing a retro (`--claim`, `--defer-rows`) stays with Python.
 */
import { randomUUID } from "node:crypto";

import { ledgerBeside, sealed, stampOf, write, type LedgerMutationEnv } from "../ledger/common.ts";
import { logAssets } from "../ledger/log-assets.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { holdingLockDb } from "../shared/lock-db.ts";
import { guarded, handled, type CommandResult } from "../shared/result.ts";
import { retroArgs } from "./start-args.ts";
import { configOf } from "./start-config.ts";
import { held, routesOf, stateOf } from "./start-state.ts";

export function logRetroStart(argv: readonly string[], env: LedgerMutationEnv): CommandResult {
  return guarded(() => {
    const { flags, repo: given, ifDue, closed } = retroArgs(argv);
    const assets = logAssets(env.cwd, env.assetsPath, env.env, true);
    const repo = repoOf(given, env, assets.repoKey);
    const config = configOf(env, assets, repo);
    const routes = routesOf(assets);
    const clock = env.now?.() ?? new Date();
    const ts = stampOf(flags, { ...env, now: () => clock });
    const now = flags.has("--now") ? Date.parse(ts) : clock.getTime();
    const target = ledgerBeside(assets, false);
    const seal = sealed(env);
    const decide = (): string | undefined =>
      held(stateOf(target.real, repo, routes), now, ifDue ? { config, closed } : undefined, repo);
    decide();
    return holdingLockDb(`${target.real}.retro.lock.sqlite`, () => {
      const line = decide();
      if (line !== undefined) return handled(0, [line]);
      const claim = randomUUID().replaceAll("-", "");
      const row = { ts, event: "retro", repo, phase: "start", claim, ...seal };
      write(target, JSON.stringify(row) + "\n", env);
      return handled(0, [`action: run retro for ${repo}; finish with --claim ${claim}`]);
    });
  });
}
