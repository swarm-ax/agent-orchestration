// `_log_repo` without `--repo`, for the plain cases only: a `Repo-name` in the repository policy,
// else the last segment of a credential-free `origin` URL. Everything else defers.
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isIPv6 } from "node:net";
import { basename, dirname, join, resolve } from "node:path";

import {
  hasDroppedGitStateEnv,
  loadPolicy,
  runGit,
  spawnTextExec,
  type GitResult,
  type Policy,
  type PolicyRead,
} from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { aliasRepo, repoKey, validRepoName, type Aliases } from "../landing/identity.ts";
import { fromCwd, readBounded } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

export type Where = { cwd: string; env: Readonly<Record<string, string | undefined>> };
export type LogCheckout = { root: Where; input: Where };

const REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);
const SUSPICIOUS = pythonRegex(
  String.raw`^unknown\Z|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`,
  "i",
);
/** `_suspicious_repo` for a plain name: its `unknown` is exact, the patterns ignore case. */
const WORKTREE = pythonRegex(String.raw`^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`, "i");
const DERIVE = "repository name needs the derivation rules";
const DOUBTFUL_EDGE = pythonRegex(
  String.raw`^[\s\x00-\x1f\x7f\u180e\ufeff]|[\s\x00-\x1f\x7f\u180e\ufeff]\Z`,
);
const TRAILING_SLASHES = pythonRegex(String.raw`/+\Z`);

function trimGitLine(raw: string, reason: string): string {
  const plain = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (raw.trim() !== plain || DOUBTFUL_EDGE.test(plain)) deferNow(reason);
  return plain;
}
/** `https://host/...`, `ssh://git@host/...` or `git@host:...`: no password, query or escapes. */
const ORIGIN = pythonRegex(
  String.raw`^(?:https://[A-Za-z0-9.-]+/|ssh://git@[A-Za-z0-9.-]+/|git@[A-Za-z0-9.-]+:)` +
    String.raw`(?:[A-Za-z0-9_][A-Za-z0-9._-]*/)*([A-Za-z0-9][A-Za-z0-9._-]*)\Z`,
);

/** git with the caller's environment; a variable the engine would drop means Python must run it. */
export function git(where: Where, argv: readonly string[]): GitResult {
  if (hasDroppedGitStateEnv(where.env)) deferNow("GIT_* variables need Python");
  return runGit(spawnTextExec, argv, { cwd: where.cwd, env: where.env });
}

export function toplevel(where: Where): string | undefined {
  const found = git(where, ["rev-parse", "--show-toplevel"]);
  const path = found.code === 0 ? trimGitLine(found.stdout, "checkout path needs Python") : "";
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
  let path = given;
  if (given.startsWith("~")) {
    const home = where.env.HOME;
    if (!(given === "~" || given.startsWith("~/")) || home?.startsWith("/") !== true)
      deferNow("checkout path needs Python");
    path = home.replace(TRAILING_SLASHES, "") + given.slice(1) || "/";
  }
  if (path.startsWith("//")) deferNow("checkout path needs Python");
  const input = { ...where, cwd: fromCwd(where.cwd, path) };
  if (!isDirectory(input.cwd)) return undefined;
  const absolute = { ...where, cwd: resolve(where.cwd, path) };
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

/** The repository key of a row when `--repo` is absent. */
function derivedRepo(where: Where, alias: (name: string) => string): string {
  return toplevel(where) === undefined ? deferNow(DERIVE) : checkoutRepo(where, alias);
}

/** The policy's `Repo-name`, aliased, when it has one. */
function policyRepo(where: Where, alias: (name: string) => string): string | undefined {
  const named = checkoutPolicy(where).fields.get("Repo-name");
  if (named === undefined) return undefined;
  return REPO.test(named) ? alias(named) : deferNow("Repo-name needs Python");
}

function checkoutRepo(where: Where, alias: (name: string) => string): string {
  return policyRepo(where, alias) ?? originRepo(where, alias);
}

function originRepo(where: Where, alias: (name: string) => string): string {
  const remote = git(where, ["config", "--get", "remote.origin.url"]);
  const url = remote.code === 0 ? trimGitLine(remote.stdout, "remote origin URL needs Python") : "";
  const last = remote.code === 0 ? (ORIGIN.exec(url)?.[1] ?? "") : "";
  const name = last.endsWith(".git") ? last.slice(0, -4) : last;
  // A configured alias vouches for a name that would otherwise look like a worktree folder.
  return REPO.test(name) && (alias(name) !== name || !SUSPICIOUS.test(name))
    ? alias(name)
    : deferNow(DERIVE);
}

const URL_SCHEME = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]*)`);
const URL_SUFFIX = pythonRegex(String.raw`[?#].*$`);
const SCP_AUTHORITY = pythonRegex(String.raw`^[^/\\]+?:(?![/\\])`);
const BRACKETED_HOST = pythonRegex(String.raw`^\[([^\[\]]+)\](?::[^\[\]]*)?\Z`);
const IP_FUTURE = pythonRegex(String.raw`^v[0-9a-fA-F]+\..+\Z`);
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`);

/** `urlsplit(raw).path` for ordinary authorities, or the path of an SCP-style remote. */
function reviewOriginPath(raw: string): string {
  if (NON_ASCII.test(raw)) deferNow("non-ASCII remote origin needs Python");
  if (!raw.includes("://")) return raw.replace(SCP_AUTHORITY, "");
  const clean = raw.replaceAll("\t", "").replaceAll("\r", "").replaceAll("\n", "");
  const authority = URL_SCHEME.exec(clean);
  const netloc = authority?.[1] ?? "";
  if (netloc.includes("[") !== netloc.includes("]")) return "";
  if (netloc.includes("[")) {
    const hostStart = netloc.lastIndexOf("@") + 1;
    const host = BRACKETED_HOST.exec(netloc.slice(hostStart))?.[1];
    if (host === undefined || netloc.indexOf("[") !== hostStart || netloc.indexOf("]") < hostStart)
      deferNow("Python's version decides a malformed bracketed remote host");
    if (!isIPv6(host) && !IP_FUTURE.test(host)) return "";
  }
  return clean.slice(authority?.[0].length ?? 0).replace(URL_SUFFIX, "");
}

type LookupAlias = (name: string) => string | undefined;

function derivedName(path: string, alias: LookupAlias): string | undefined {
  if (NON_ASCII.test(path)) deferNow("non-ASCII repository path needs Python");
  const last = repoKey(path);
  const name = last.endsWith(".git") ? last.slice(0, -4) : last;
  const mapped = alias(name);
  if (mapped !== undefined) return mapped;
  return name === "" || name === "unknown" || name.startsWith(".") || WORKTREE.test(name)
    ? undefined
    : name;
}

function remoteRepo(where: Where, alias: LookupAlias): string | undefined {
  const remote = git(where, ["config", "--get", "remote.origin.url"]);
  if (remote.code !== 0) return undefined;
  const path = reviewOriginPath(strip(remote.stdout));
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return deferNow("invalid remote origin escape needs Python");
  }
  return derivedName(decoded, alias);
}

function commonRepoPath(where: Where, fallback?: string): string | undefined {
  const common = git(where, ["rev-parse", "--git-common-dir"]);
  if (common.code !== 0) return fallback;
  const raw = strip(common.stdout);
  if (raw === "") return undefined;
  let path: string;
  try {
    path = realpathSync.native(fromCwd(where.cwd, raw));
    accessSync(path, constants.R_OK | constants.X_OK);
  } catch {
    return fallback === undefined ? undefined : deferNow(DERIVE);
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
  const remote = remoteRepo(where, alias);
  if (remote !== undefined) return remote;
  const path = commonRepoPath(where, fallback);
  return path === undefined ? undefined : derivedName(path, alias);
}

/**
 * The policy, origin, common Git directory and directory basename of an explicit checkout. A caller
 * that already read the policy passes it, errors included: Python ignores an invalid `Repo-name`.
 */
export function logCheckoutRepo(
  where: Where,
  alias: (name: string) => string,
  policy = policyAt(where.cwd),
  bounded = true,
): string | undefined {
  const named = policy.fields.get("Repo-name");
  if (named !== undefined && !(policy.typed && !validRepoName(named)))
    return !bounded || REPO.test(named) ? alias(named) : deferNow("Repo-name needs Python");
  const lookup: LookupAlias = (name) => {
    const mapped = alias(name);
    return mapped === name ? undefined : mapped;
  };
  const path =
    remoteRepo(where, lookup) ?? derivedName(commonRepoPath(where, where.cwd) ?? where.cwd, lookup);
  return !bounded || path === undefined || REPO.test(path) ? path : deferNow(DERIVE);
}

/** Note events can use the checkout directory when it has no origin. */
export function logNoteRepo(
  where: Where,
  alias: (name: string) => string,
): { repo: string | undefined; fallback: boolean } {
  if (
    toplevel(where) !== undefined &&
    git(where, ["config", "--get", "remote.origin.url"]).code === 1
  )
    return { repo: logCheckoutRepo(where, alias), fallback: true };
  return { repo: repoOf("", where, alias), fallback: false };
}

/**
 * `_log_repo` without `--repo` for `item`, also outside a checkout: there the folder's `Repo-name`,
 * else the folder's name, else `undefined` (`None`) for a name that looks like a worktree and has no
 * alias. A git that finds an origin or a git folder defers.
 */
export function itemRepo(where: Where, alias: (name: string) => string): string | undefined {
  if (toplevel(where) !== undefined) return checkoutRepo(where, alias);
  return policyRepo(where, alias) ?? folderRepo(where, alias);
}

function folderRepo(where: Where, alias: (name: string) => string): string | undefined {
  const origin = git(where, ["config", "--get", "remote.origin.url"]).code;
  const last = basename(where.cwd);
  if (origin !== 1 || git(where, ["rev-parse", "--git-common-dir"]).code === 0 || !REPO.test(last))
    deferNow(DERIVE);
  const name = last.endsWith(".git") ? last.slice(0, -4) : last;
  // As above, aliases with a cycle (a name to itself too) defer when the assets are read.
  return alias(name) !== name || (name !== "unknown" && !WORKTREE.test(name))
    ? alias(name)
    : undefined;
}

/** `_repo_key` of a name `os.path.normpath` cannot rewrite: the last segment of a path. */
function lastSegment(given: string): string {
  const parts = given.split("/").filter((part) => part !== "");
  const last = parts.at(-1) ?? "";
  return parts.includes(".") || parts.includes("..") ? "" : last;
}

/**
 * `--repo` as given when it is already a plain name, else the derived one. With `alias`
 * (`_alias_repo` under the caller's assets) a path such as `owner/name` names its last segment.
 */
export function repoOf(given: string, where: Where, alias?: (name: string) => string): string {
  if (given === "") return derivedRepo(where, alias ?? ((name) => name));
  return explicitRepo(given, alias);
}

export function explicitRepo(given: string, alias?: (name: string) => string): string {
  const name = alias === undefined ? given : lastSegment(given);
  if (!REPO.test(name)) deferNow(DERIVE);
  return alias === undefined ? name : alias(name);
}
