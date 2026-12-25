// What the batch tick prints or writes after its claim: the worktree note of `worktree_advisory`
// and the actions of `_tick_tier_actions`. Each guard proves there is nothing to say, or defers
// before the lock.
import { createHash } from "node:crypto";
import { readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { runGit, spawnTextExec } from "../../core/entry.ts";
import { requireStandardTiers } from "../ledger/history-host.ts";
import { deferNow } from "../selection/types.ts";
import type { BoardEnv } from "./sandbox.ts";
import type { TickHost } from "./state.ts";
import { requireStandardPools } from "./tick-quirks.ts";
import { requireNoFastRuns } from "./tick-runs.ts";

const SUMMARY = ".worktrees-";
const GIT_SECONDS = 2;

/** The folder's names, or none when it is cleanly absent. */
function names(dir: string): string[] {
  try {
    return readdirSync(realpathSync(dir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return deferNow("assets directory unreadable");
  }
}

/** `worktree_advisory` without `--repo`: no note unless this checkout's summary exists, which defers. */
export function requireNoSummary(env: BoardEnv, host: TickHost): void {
  const summaries = names(host.dir).filter((name) => name.startsWith(SUMMARY));
  if (summaries.length === 0) return;
  const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  const vars = env.env ?? process.env;
  const git = runGit(spawnTextExec, args, {
    cwd: resolve(env.cwd),
    env: vars,
    timeoutMs: GIT_SECONDS * 1000,
  });
  // Python reads no summary when git fails or times out.
  if (git.code !== 0) return;
  let common: string;
  try {
    common = realpathSync(git.stdout.trim());
  } catch {
    return deferNow("git common directory needs Python");
  }
  const identity = createHash("sha256").update(common).digest("hex");
  if (summaries.includes(`${SUMMARY}${identity}.json`)) deferNow("worktree summary needs Python");
}

/**
 * `_tick_tier_actions` gives nothing: the catalog keeps the standard tiers standard, no native
 * pool's settings file sets a fast tier, and no usage row of a thread at work names one. Approvals
 * only matter for a fast tier. Anything else defers.
 */
export function requireNoTierActions(
  env: BoardEnv,
  host: TickHost,
  active: ReadonlySet<string>,
): void {
  const vars = env.env ?? process.env;
  const catalog = requireStandardTiers({ cwd: env.cwd, assetsPath: env.assetsPath, env: vars });
  requireStandardPools(host.assets, catalog, resolve(env.cwd), vars);
  if (host.flagFast)
    requireNoFastRuns(host.assets, catalog, join(host.dir, "ledger.jsonl"), active);
}
