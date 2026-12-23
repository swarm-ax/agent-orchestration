/** The host side of `worktrees`: git, the guards that keep the defaults, and the advisory cache. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { loadAssets, preference, runGit, spawnTextExec } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { openAssets } from "../../host/assets.ts";
import { openPolicy } from "../../host/policy.ts";
import type { Env } from "../../slice-router/router.ts";
import { writeAtomic } from "../board/snapshot.ts";
import { deferNow } from "../shared/result.ts";

export type Context = { cwd: string; assetsPath: string; env: Env };

export const MIN_IDLE_HOURS = 24;
const SUMMARY_MAX_BYTES = 64 * 1024;

/** Text Python would read from other bytes than the ones Node decoded. */
export function exact(text: string): string {
  if (text.includes("\ufffd")) deferNow("a path or ref is not UTF-8");
  return text;
}

export function git(ctx: Context, cwd: string, ...args: string[]): string {
  const done = runGit(spawnTextExec, args, {
    cwd,
    env: { ...ctx.env, GIT_OPTIONAL_LOCKS: "0" },
    keepEnv: ["GIT_*"],
    timeoutMs: 2000,
  });
  if (done.code !== 0) deferNow("a git call failed");
  return strip(exact(done.stdout));
}

export const hex = (value: string): string => createHash("sha256").update(value).digest("hex");

/** `Path.resolve()`: links are followed as far as the path exists. */
export function loosely(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(loosely(parent), basename(path));
  }
}

/** Guards the host inputs: anything that could change the defaults or add output defers. */
export function requireDefaults(ctx: Context): void {
  if (ctx.assetsPath.startsWith("~")) deferNow("assets path needs expanding");
  openAssets(ctx);
  const loaded = loadAssets(resolve(ctx.cwd, ctx.assetsPath), (path) => readFileSync(path));
  if (!loaded.ok || preference(loaded.assets, "worktrees") !== undefined)
    deferNow("preferences.worktrees needs Python");
  const top = git(ctx, ctx.cwd, "rev-parse", "--show-toplevel");
  for (const root of new Set([top, ctx.cwd])) {
    const policy = openPolicy(root);
    if (policy.fields.has("Worktrees") || policy.invalidFields.has("Worktrees"))
      deferNow("a Worktrees policy needs Python");
  }
}

/** The advisory's cache of retirable checkouts, written as `_save_worktree_summary` does. */
export function saveSummary(ctx: Context, retirable: readonly string[]): () => void {
  const common = git(ctx, ctx.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const identity = hex(loosely(common));
  const home = dirname(realpathSync(resolve(ctx.cwd, ctx.assetsPath)));
  const eligible = retirable.map((path) => hex(loosely(path)).slice(0, 16)).sort();
  const seconds = String(Date.now() / 1000);
  const at = seconds.includes(".") ? seconds : seconds + ".0";
  const payload =
    `{"repo":"${identity}","at":${at},"min_idle_hours":${MIN_IDLE_HOURS},` +
    `"count":${eligible.length},"eligible":${JSON.stringify(eligible)}}\n`;
  return () => {
    if (payload.length > SUMMARY_MAX_BYTES) return;
    mkdirSync(home, { recursive: true });
    writeAtomic(join(home, `.worktrees-${identity}.json`), payload);
  };
}
