/**
 * `orch.py log --event retro --repo R (--phase start [--if-due [--closed-issue REF]] | --claim ID)`
 * (`_log_non_attempt` and `_log_retro_marker`). The retro lock is taken as Python takes it, before
 * the ledger's write lock; the ledger is judged once without it, so a defer on its contents creates
 * no lock file, and again under it. An unsafe lock file or sidecar defers before either lock is
 * made. `--claim` closes the retro; `--defer-rows` stays with Python.
 */
import { randomUUID } from "node:crypto";

import {
  ledgerBeside,
  requireSafeWriteLock,
  sealParts,
  stampOf,
  writeWithHost,
  type LedgerMutationEnv,
  type Target,
} from "../ledger/common.ts";
import { logAssets } from "../ledger/log-assets.ts";
import { explicitRepo } from "../ledger/log-repo.ts";
import { rowLine, shownRepo } from "../ledger/note.ts";
import { deferOnUnsafeLock, holdingLockDb } from "../shared/lock-db.ts";
import { guarded, handled, type CommandResult } from "../shared/result.ts";
import { retroArgs } from "./start-args.ts";
import { configOf } from "./start-config.ts";
import { held, routedIssues, routesOf, sameClaim, stateOf } from "./start-state.ts";

export function logRetroStart(argv: readonly string[], env: LedgerMutationEnv): CommandResult {
  return guarded(() => {
    const { flags, repo: given, ifDue, claim, closed } = retroArgs(argv);
    const assets = logAssets(env.cwd, env.assetsPath, env.env, true);
    const repo = explicitRepo(given, assets.aliases);
    const config = configOf(env, assets, repo);
    const routes = routesOf(assets);
    const clock = env.now?.() ?? new Date();
    const ts = stampOf(flags, { ...env, now: () => clock });
    const now = flags.has("--now") ? Date.parse(ts) : clock.getTime();
    const target = ledgerBeside(assets, false);
    requireSafeWriteLock(target);
    deferOnUnsafeLock(`${target.real}.retro.lock.sqlite`);
    const seal = sealParts(env);
    if (claim !== undefined)
      return close(env, target, routes, { ts, event: "retro", repo, claim }, seal);
    const decide = (): string | undefined =>
      held(
        stateOf(target.real, repo, routes),
        now,
        ifDue ? { config, closed } : undefined,
        shownRepo(repo),
      );
    decide();
    return holdingLockDb(`${target.real}.retro.lock.sqlite`, () => {
      const line = decide();
      if (line !== undefined) return handled(0, [line]);
      const opened = randomUUID().replaceAll("-", "");
      const row = { ts, event: "retro", repo, phase: "start", claim: opened };
      writeWithHost(
        target,
        (host) =>
          rowLine({
            ...row,
            host_id: host,
            idempotency_key: seal.key,
            skill_version: seal.version,
          }),
        env,
      );
      return handled(0, [
        `action: run retro for ${shownRepo(repo)}; finish with --claim ${opened}`,
      ]);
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
  seal: { key: string; version: string },
): CommandResult {
  const { repo, claim } = row;
  const open = (): boolean => sameClaim(stateOf(target.real, repo, routes).marker?.claim, claim);
  const report = (): string[] => routedIssues(target.real, repo, claim);
  if (open()) report();
  return holdingLockDb(`${target.real}.retro.lock.sqlite`, () => {
    if (!open()) return handled(0, ["ok: retro claim already closed or replaced"]);
    const issues = report();
    writeWithHost(
      target,
      (host) =>
        rowLine({ ...row, host_id: host, idempotency_key: seal.key, skill_version: seal.version }),
      env,
    );
    // Routes exist only for an approved `retro.upstream_auto`, which always prints the line.
    const upstream =
      issues.length === 0 && routes.size === 0
        ? []
        : [`routed upstream: ${issues.join(", ") || "none"}`];
    return handled(0, [...upstream, `ok: logged retro for ${shownRepo(repo)}`]);
  });
}
