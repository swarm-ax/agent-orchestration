/** The host side of `worktrees`: git, the guards that keep the defaults, and the advisory cache. */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { loadAssets, preference, runGit, spawnTextExec } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { openAssets } from "../../host/assets.ts";
import { openPolicy } from "../../host/policy.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { Env } from "../../slice-router/router.ts";
import { writeAtomic } from "../board/snapshot.ts";
import { deferNow } from "../shared/result.ts";

export type Context = { cwd: string; assetsPath: string; env: Env };

export const MIN_IDLE_HOURS = 24;
const SUMMARY_MAX_BYTES = 64 * 1024;
// GIT_* variables that change nothing a read runs or prints. Any other one (tracing, another
// directory or config) could act on a git call made before a defer.
const HARMLESS = pythonRegex(
  "^GIT_(EDITOR|OPTIONAL_LOCKS|CONFIG_NOSYSTEM|(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE))$",
);
// Config that lets `ls-files` or `status` run a program, which a later defer would repeat.
const FILTER = pythonRegex(String.raw`^filter\..*\.(clean|process)\n`, "s");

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

/** Defers where `ls-files` or `status` in `cwd` could run an fsmonitor or a filter. */
export function requireNoPrograms(ctx: Context, cwd: string): void {
  for (const entry of git(ctx, cwd, "config", "--list", "-z").split("\0"))
    if (
      FILTER.test(entry) ||
      (entry.startsWith("core.fsmonitor") && entry !== "core.fsmonitor\nfalse")
    )
      deferNow("git config can run a program during status");
}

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
  const steering = Object.keys(ctx.env).find(
    (name) => name.startsWith("GIT_") && !HARMLESS.test(name),
  );
  if (steering !== undefined) deferNow(`${steering} can steer git`);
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
    const target = join(home, `.worktrees-${identity}.json`);
    // Python sets the mode itself; the creating open is subject to the umask.
    if (writeAtomic(target, payload)) chmodSync(target, 0o600);
  };
}
