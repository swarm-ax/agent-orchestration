/**
 * `orch.py log --event retro --repo R (--phase start [--if-due [--closed-issue REF]] | --claim ID)`
 * (`_log_non_attempt` and `_log_retro_marker`). The retro lock is taken as Python takes it, before
 * the ledger's write lock; the ledger is judged once without it, so a defer on its contents creates
 * no lock file, and again under it. An unsafe write lock is found with the retro lock already made,
 * as Python makes it. `--claim` closes the retro, keeping the `--defer-rows` lines open.
 */
import { randomUUID } from "node:crypto";

import {
  ledgerBeside,
  sealParts,
  stampOf,
  writeWithHost,
  type LedgerMutationEnv,
  type Target,
} from "../ledger/common.ts";
import { logAssets } from "../ledger/log-assets.ts";
import { repoOf } from "../ledger/log-repo.ts";
import { holdingLockDb } from "../shared/lock-db.ts";
import { guarded, handled, type CommandResult } from "../shared/result.ts";
import { inCutoff, lineIds } from "./deferred-rows.ts";
import { retroArgs } from "./start-args.ts";
import { configOf } from "./start-config.ts";
import { held, routedIssues, routesOf, sameClaim, stateOf, type State } from "./start-state.ts";

export function logRetroStart(argv: readonly string[], env: LedgerMutationEnv): CommandResult {
  return guarded(() => {
    const { flags, repo: given, ifDue, claim, deferred, closed } = retroArgs(argv);
    const assets = logAssets(env.cwd, env.assetsPath, env.env, true);
    const repo = repoOf(given, env, assets.repoKey);
    const config = configOf(env, assets, repo);
    const rows = deferred === undefined ? [] : lineIds(flags, env, deferred);
    const routes = routesOf(assets);
    const clock = env.now?.() ?? new Date();
    const ts = stampOf(flags, { ...env, now: () => clock });
    const now = flags.has("--now") ? Date.parse(ts) : clock.getTime();
    const target = ledgerBeside(assets, false);
    const seal = sealParts(env);
    if (claim !== undefined)
      return close(env, target, routes, { ts, event: "retro", repo, claim }, rows, seal);
    const decide = (): string | undefined =>
      held(stateOf(target.real, repo, routes), now, ifDue ? { config, closed } : undefined, repo);
    decide();
    return holdingLockDb(`${target.real}.retro.lock.sqlite`, () => {
      const line = decide();
      if (line !== undefined) return handled(0, [line]);
      const opened = randomUUID().replaceAll("-", "");
      const row = { ts, event: "retro", repo, phase: "start", claim: opened };
      writeWithHost(
        target,
        (host) =>
          JSON.stringify({
            ...row,
            host_id: host,
            idempotency_key: seal.key,
            skill_version: seal.version,
          }) + "\n",
        env,
      );
      return handled(0, [`action: run retro for ${repo}; finish with --claim ${opened}`]);
    });
  });
}

type Closing = { repo: string; claim: string } & Record<string, string>;

/** `_log_retro_marker` with `--claim`: the row that closes the retro the claim opened. */
function close(
  env: LedgerMutationEnv,
  target: Target,
  routes: ReadonlyMap<string, string>,
  row: Closing,
  deferred: readonly number[],
  seal: { key: string; version: string },
): CommandResult {
  const { repo, claim } = row;
  const opened = (): State | undefined => {
    const state = stateOf(target.real, repo, routes);
    return sameClaim(state.marker?.claim, claim) ? state : undefined;
  };
  const report = (): string[] => routedIssues(target.real, repo, claim);
  if (opened() !== undefined) report();
  return holdingLockDb(`${target.real}.retro.lock.sqlite`, () => {
    const state = opened();
    if (state === undefined) return handled(0, ["ok: retro claim already closed or replaced"]);
    if (deferred.length > 0) inCutoff(state, deferred);
    const issues = report();
    writeWithHost(
      target,
      (host) =>
        JSON.stringify({
          ...row,
          ...(deferred.length > 0 ? { deferred } : {}),
          host_id: host,
          idempotency_key: seal.key,
          skill_version: seal.version,
        }) + "\n",
      env,
    );
    // Routes exist only for an approved `retro.upstream_auto`, which always prints the line.
    const upstream =
      issues.length === 0 && routes.size === 0
        ? []
        : [`routed upstream: ${issues.join(", ") || "none"}`];
    return handled(0, [...upstream, `ok: logged retro for ${repo}`]);
  });
}
