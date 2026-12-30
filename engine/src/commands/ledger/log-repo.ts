import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import {
  hasDroppedGitStateEnv,
  loadPolicy,
  runGit,
  spawnTextExec,
  strip,
  type GitResult,
  type Policy,
  type PolicyRead,
} from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shown } from "../../supervision/text.ts";
import { aliasRepo, repoKey, validRepoName, type Aliases } from "../landing/identity.ts";
import { fromCwd, readBounded } from "../ops/files.ts";
import { expandUser, pyJoin, pyNormpath } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { derivedName, remoteRepo, type LookupAlias } from "./log-origin.ts";

export type Where = {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  keepGitEnv?: readonly string[];
};
/** _shown limits the message only. Ledger keys always retain the full name. */
export const shownRepo = (name: string): string => shown(name, 80);

type Alias = Aliases | ((name: string) => string);
export type LogCheckout = { root: Where; input: Where };

const DOUBTFUL_EDGE = pythonRegex(String.raw`^[\x00-\x1f\x7f]|[\x00-\x1f\x7f]\Z`);

function checkoutPath(raw: string): string {
  const path = strip(raw);
  if (DOUBTFUL_EDGE.test(path)) deferNow("checkout path needs Python");
  return path;
}

/** git with the caller's environment; a variable the engine would drop means Python must run it. */
export function git(where: Where, argv: readonly string[]): GitResult {
  const keepEnv = where.keepGitEnv;
  if (hasDroppedGitStateEnv(where.env, keepEnv)) deferNow("GIT_* variables need Python");
  return runGit(spawnTextExec, argv, {
    cwd: where.cwd,
    env: where.env,
    ...(keepEnv === undefined ? {} : { keepEnv }),
  });
}

/** These read-only probes inherit Git configuration and checkout overrides like _git. */
function identityGit(where: Where, argv: readonly string[]): GitResult {
  return git({ ...where, keepGitEnv: where.keepGitEnv ?? ["GIT_*"] }, argv);
}

export function toplevel(where: Where): string | undefined {
  const found = identityGit(where, ["rev-parse", "--show-toplevel"]);
  const path = found.code === 0 ? checkoutPath(found.stdout) : "";
  return found.code === 0 && path !== "" ? path : undefined;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    return deferNow("checkout path needs Python");
  }
}

/** Python checks the spelling as supplied, then takes abspath and asks Git for the root. */
export function logCheckout(given: string, where: Where): LogCheckout | undefined {
  if (given === "") return { root: where, input: where };
  const path = expandUser(given, where.env.HOME);
  if (path === undefined) deferNow("checkout path needs Python");
  const input = { ...where, cwd: fromCwd(where.cwd, path) };
  if (!isDirectory(input.cwd)) return undefined;
  const absolute = { ...where, cwd: pyNormpath(pyJoin(where.cwd, path)) };
  const top = toplevel(absolute);
  const root = top !== undefined && isDirectory(top) ? { ...where, cwd: top } : absolute;
  return { root, input };
}

function policyAt(root: string): Policy {
  const read: PolicyRead = (file) => {
    const path = join(root, file);
    if (isAbsent(path)) return undefined;
    const bytes = readBounded(path, 1024 * 1024);
    if (typeof bytes === "string" || bytes.length > 1024 * 1024) throw new Error("unreadable");
    return bytes;
  };
  const policy = loadPolicy(root, read);
  return policy.errors.length === 0 ? policy : deferNow("repository policy needs Python");
}

/** The repository policy of the checkout (or of `cwd` outside one); any diagnostic defers. */
export function checkoutPolicy(where: Where, preferDirectory = false): Policy {
  const root = toplevel(where) ?? where.cwd;
  if (preferDirectory && root !== where.cwd) {
    const local = policyAt(where.cwd);
    if (local.found) return local;
  }
  return policyAt(root);
}

function commonRepoPath(where: Where, fallback?: string): string | undefined {
  const common = identityGit(where, ["rev-parse", "--git-common-dir"]);
  if (common.code !== 0) return fallback;
  const raw = strip(common.stdout);
  let path = fromCwd(where.cwd, raw);
  try {
    path = realpathSync.native(path);
  } catch {
    // Python realpath is non-strict when a component is inaccessible.
    path = pyNormpath(path);
  }
  return basename(path).startsWith(".") ? dirname(path) : path;
}

/** Checkout identity for a review receipt, resolved independently of any explicit name. */
export function reviewCheckoutRepo(
  where: Where,
  aliases: Aliases,
  fallback?: string,
): string | undefined {
  const named = checkoutPolicy(where, true).fields.get("Repo-name");
  if (named !== undefined && validRepoName(named)) return aliasRepo(named, aliases) ?? named;
  const alias = (name: string): string | undefined => aliases.get(name);
  const remote = remoteRepo(
    identityGit(where, ["config", "--get", "remote.origin.url"]),
    where.env,
    alias,
  );
  if (remote !== undefined) return remote;
  const path = commonRepoPath(where, fallback);
  return path === undefined ? undefined : derivedName(path, alias, where.env);
}

/**
 * The policy, origin, common Git directory and directory basename of an explicit checkout. A caller
 * that already read the policy passes it, errors included: Python ignores an invalid `Repo-name`.
 */
export function logCheckoutRepo(
  where: Where,
  alias: Alias,
  policy = policyAt(where.cwd),
): string | undefined {
  const named = policy.fields.get("Repo-name");
  if (named !== undefined && validRepoName(named)) return explicitRepo(named, alias);
  const lookup: LookupAlias = (name) => {
    if (typeof alias !== "function") return alias.get(name);
    const mapped = alias(name);
    return mapped === name ? undefined : mapped;
  };
  return (
    remoteRepo(identityGit(where, ["config", "--get", "remote.origin.url"]), where.env, lookup) ??
    derivedName(commonRepoPath(where, where.cwd) ?? where.cwd, lookup, where.env)
  );
}

/** `_log_repo` without `--repo`, using the Git root or the current directory outside Git. */
export function itemRepo(where: Where, alias: Alias): string | undefined {
  const top = toplevel(where);
  const root = top === undefined || !isDirectory(top) ? where : { ...where, cwd: top };
  return logCheckoutRepo(root, alias);
}

/** Note events can use the checkout directory when it has no origin. */
export function logNoteRepo(
  where: Where,
  alias: Alias,
): { repo: string | undefined; fallback: boolean } {
  if (
    toplevel(where) !== undefined &&
    identityGit(where, ["config", "--get", "remote.origin.url"]).code === 1
  )
    return { repo: itemRepo(where, alias), fallback: true };
  return { repo: repoOf("", where, alias), fallback: false };
}

/** `_log_repo` returns no name when both the origin and directory look like worktrees. */
export function repoOf(
  given: string,
  where: Where,
  alias: Alias = (name) => name,
): string | undefined {
  return given === "" ? itemRepo(where, alias) : explicitRepo(given, alias);
}

/** Only inferred names lose a trailing .git or undergo the suspicious-name check. */
export function explicitRepo(given: string, alias: Alias): string {
  const key = repoKey(given);
  return typeof alias === "function" ? alias(key) : (alias.get(key) ?? key);
}
