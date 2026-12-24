// What the batch tick prints or writes after its claim that this port does not: the worktree note of
// `worktree_advisory` and the actions of `_tick_tier_actions`. Each guard proves there is nothing to
// say, or defers before the lock.
import { createHash } from "node:crypto";
import { readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import { runGit, spawnTextExec } from "../../core/entry.ts";
import { deferNow } from "../selection/types.ts";
import { absent, type BoardEnv } from "./sandbox.ts";
import type { TickHost } from "./state.ts";

// `probe_account_home` of the default pools, and the file `_fast_provider_defaults` opens there.
const FAST_FILES = [
  ["CODEX_HOME", ".codex", "config.toml"],
  ["CLAUDE_CONFIG_DIR", ".claude", "settings.json"],
] as const;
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
 * `_tick_tier_actions` gives nothing: no provider pools or fast approvals of the assets' own, no
 * local catalog, no fast tier file in the default pools' homes, and, for a thread at work, no ledger
 * rows to scan. Anything else is T3's port and defers.
 */
export function requireNoTierActions(env: BoardEnv, host: TickHost, active: boolean): void {
  const raw = host.assets?.raw;
  const providers = raw?.get("providers");
  if (!(
    providers === undefined ||
    providers === null ||
    (Array.isArray(providers) && providers.length === 0)
  ))
    deferNow("tier actions need Python");
  if (raw !== undefined && preference(raw, "approved_fast") !== undefined)
    deferNow("fast approvals need Python");
  const found = names(host.dir);
  if (found.includes("catalog.local.yaml")) deferNow("local catalog needs Python");
  const vars = env.env ?? process.env;
  for (const [name, folder, file] of FAST_FILES) {
    // Python's `or`: an empty value falls back to the home folder.
    const given = vars[name];
    const home = given === undefined || given === "" ? join(env.home, folder) : given;
    if (home.startsWith("~") || !env.home.startsWith("/"))
      deferNow("tier settings path needs Python");
    if (!absent(resolve(env.cwd, home, file))) deferNow("fast tier settings need Python");
  }
  if (active && host.flagFast && found.some((entry) => entry.startsWith("ledger.jsonl")))
    deferNow("tier runs need Python");
}
