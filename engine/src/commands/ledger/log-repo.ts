// `_log_repo` without `--repo`, for the plain cases only: a `Repo-name` in the repository policy,
// else the last segment of a credential-free `origin` URL. Everything else defers.
import { basename, dirname, join } from "node:path";

import {
  hasDroppedGitStateEnv,
  loadPolicy,
  runGit,
  spawnTextExec,
  type GitResult,
  type Policy,
  type PolicyRead,
} from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readBounded } from "../ops/files.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";

export type Where = { cwd: string; env: Readonly<Record<string, string | undefined>> };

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

/** The repository policy of the checkout (or of `cwd` outside one); any diagnostic defers. */
export function checkoutPolicy(where: Where): Policy {
  const root = toplevel(where) ?? where.cwd;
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

const REVIEW_REPO = pythonRegex(String.raw`^[A-Za-z0-9._-]+\Z`);
const REMOTE_AUTHORITY = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9+.-]*://[^/]*`);
const SCP_AUTHORITY = pythonRegex(String.raw`^[^/\\:]+:(?![/\\])`);
const URL_SUFFIX = pythonRegex(String.raw`[?#].*$`);

function reviewRepoName(raw: string, alias: (name: string) => string): string | undefined {
  const last = basename(raw);
  const name = last.endsWith(".git") ? last.slice(0, -4) : last;
  if (!REVIEW_REPO.test(name) || name === "." || name === "..") return undefined;
  const canonical = alias(name);
  return canonical !== name || !SUSPICIOUS.test(name) ? canonical : undefined;
}

/** Repository identity for a review receipt, using the checkout's policy, remote or Git directory. */
export function reviewCheckoutRepo(
  where: Where,
  alias: (name: string) => string,
): string | undefined {
  if (toplevel(where) === undefined) return undefined;
  const policy = checkoutPolicy(where);
  const named = policy.fields.get("Repo-name");
  if (policy.invalidFields.has("Repo-name")) deferNow("Repo-name needs Python");
  if (named !== undefined)
    return REVIEW_REPO.test(named) && named !== "." && named !== ".."
      ? alias(named)
      : deferNow("Repo-name needs Python");
  const origin = git(where, ["config", "--get", "remote.origin.url"]);
  if (origin.code === 0) {
    const raw = trimGitLine(origin.stdout, "remote origin URL needs Python");
    const path = REMOTE_AUTHORITY.test(raw)
      ? raw.replace(REMOTE_AUTHORITY, "").replace(URL_SUFFIX, "")
      : raw.replace(SCP_AUTHORITY, "");
    return reviewRepoName(path, alias);
  }
  if (origin.code !== 1) return undefined;
  const common = git(where, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code !== 0) return undefined;
  const path = trimGitLine(common.stdout, "Git directory needs Python");
  return reviewRepoName(basename(path).startsWith(".") ? dirname(path) : path, alias);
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
  const name = alias === undefined ? given : lastSegment(given);
  if (!REPO.test(name)) deferNow(DERIVE);
  return alias === undefined ? name : alias(name);
}
