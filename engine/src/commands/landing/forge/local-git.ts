// The checkout's git as `orch_core._git` / `_run_git` and `orch_landing_base` run it for the base
// invariance (F10.1-F10.3): a timeout from the call, else what is left of land-check's git deadline
// (`core._git_deadline`), and `ensure_commits_local`, the read-only fetch of missing commits.
// Python's per-invocation `_git_cache` is not kept: every read runs live, which answers the same
// unless the checkout changes outside a fetch. Git runs through `runGit` with every GIT_* variable
// of the environment kept, as Python's git inherits `os.environ`: an alternate object store, a
// GIT_DIR or a config variable decides what both find. `runGit` still turns prompts, askpass
// helpers, editors and pagers off, and a read without a deadline stops after 60 s. Python's fetch
// can still ask an askpass helper (`GIT_ASKPASS`, `core.askPass`, `SSH_ASKPASS`) for credentials;
// here such a fetch fails, so the commit stays missing and the check holds (fail-closed).
import { runGit } from "../../../core/entry.ts";
import type { Exec, GitOptions, GitResult } from "../../../core/entry.ts";
import { splitLines } from "../../../core/yaml.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { markForge } from "../../../slice-router/wrote.ts";
import { isCommitSha, reviewCommit } from "../../review/refs.ts";
import type { Git } from "../../review/refs.ts";
import { Defer } from "../../review/report-text.ts";
import type { ForgeItem } from "../forge-item.ts";
import type { PyJson } from "./py-json.ts";
import { checkoutForgeRemotes } from "./remotes.ts";

export const AUTO_FETCH_TIMEOUT = 15;
export const AUTO_FETCH_MAX_SHAS = 4;
const FETCH = [
  "fetch",
  "--no-write-fetch-head",
  "--no-auto-maintenance",
  "--no-tags",
  "--refmap=",
  "--no-recurse-submodules",
  "--no-prune",
  "--no-prune-tags",
  "--",
];
/** `runGit`'s `keepEnv` for Python's inherited environment. */
export const INHERITED = ["GIT_*"];
// `str.isdecimal()` on an item id, which `ForgeItem.parse` keeps ASCII.
const DECIMAL = pythonRegex(String.raw`^[0-9]+\Z`);

/** What the base checks run git with. */
export interface LocalGitPorts {
  readonly exec: Exec;
  /** `os.environ`. */
  readonly env: GitOptions["env"];
  /** `time.monotonic()`, the clock of every deadline. */
  readonly clock: () => number;
  /** `core._git_deadline`: the monotonic deadline land-check sets for its git reads, or null. */
  readonly gitDeadline: number | null;
  /** Only a test passes it: the host whose command forms the worktree advice prints. */
  readonly platform?: NodeJS.Platform;
}

/** `remaining_deadline`'s `TimeoutError("wait-checks budget expired")`. */
export class DeadlineExpired extends Error {}

/** `remaining_deadline(deadline, cap=cap)`: the seconds left, capped, or `cap` without a deadline. */
export function remainingDeadline(
  ports: Pick<LocalGitPorts, "clock">,
  deadline: number | null,
  cap: number | null = null,
): number | null {
  if (deadline === null) return cap;
  const left = deadline - ports.clock();
  if (left <= 0) throw new DeadlineExpired("wait-checks budget expired");
  // Python's min(left, cap) keeps `left` unless `cap` is smaller.
  return cap !== null && cap < left ? cap : left;
}

/** Python decodes git's output strictly, so a byte that is not UTF-8 raises there. */
function decoded(run: GitResult): GitResult {
  if (run.stdout.includes("\ufffd") || run.stderr.includes("\ufffd"))
    throw new Defer("Python's text pipe raises UnicodeDecodeError on this git output");
  return run;
}

/** `_run_git(root, *args, timeout=timeout)`, as text Python can decode. */
export function runLocalGit(
  ports: LocalGitPorts,
  root: string,
  args: readonly string[],
  timeout: number | null = null,
): GitResult {
  const left = timeout ?? (ports.gitDeadline === null ? null : ports.gitDeadline - ports.clock());
  const limit: Pick<GitOptions, "timeoutMs"> = left === null ? {} : { timeoutMs: left * 1000 };
  const options: GitOptions = { cwd: root, env: ports.env, keepEnv: INHERITED, ...limit };
  return decoded(runGit(ports.exec, args, options));
}

/** `_git(root, "--no-replace-objects", ...)` as the review helpers' `Git`. */
export function localGit(ports: LocalGitPorts, root: string, timeout: number | null = null): Git {
  return (args) => runLocalGit(ports, root, ["--no-replace-objects", ...args], timeout);
}

/** `next(core._checkout_forge_remotes(root, repo), None)`: Python's generator stops at the first
 * remote that names `repo`, so later remotes are not read. */
export function firstForgeRemote(ports: LocalGitPorts, root: string, repo: string): string | null {
  const plain: Git = (args) => runLocalGit(ports, root, args);
  const listing = plain(["remote"]);
  if (listing.code !== 0) return null;
  for (const name of splitLines(listing.text))
    if (checkoutForgeRemotes(plain, repo, [name]).length > 0) return name;
  return null;
}

export interface FetchOptions {
  readonly prHead?: string | null;
  readonly adapter?: PyJson;
  readonly timeout?: number | null;
  readonly deadline?: number | null;
}

/** `max(0.05, min(15.0, float(timeout)))`, with Python's argument order for NaN. */
function fetchCap(timeout: number | null): number {
  if (timeout === null) return AUTO_FETCH_TIMEOUT;
  const low = timeout < AUTO_FETCH_TIMEOUT ? timeout : AUTO_FETCH_TIMEOUT;
  return low > 0.05 ? low : 0.05;
}

/** Whether a missing `sha` is the GitHub PR head, which `refs/pull/N/head` may still bring. */
function pullHead(sha: string, item: ForgeItem, options: FetchOptions): boolean {
  const { prHead = null, adapter = null } = options;
  return (
    prHead !== null &&
    prHead !== "" &&
    sha === prHead.toLowerCase() &&
    DECIMAL.test(item.itemId) &&
    (adapter === "github" || item.repo.startsWith("github.com/"))
  );
}

/**
 * `ensure_commits_local(core, repo_dir, item, shas, ...)`: fetch at most four missing commits from
 * the first forge remote, read-only (no ref, no FETCH_HEAD), each under min(15 s, timeout) and the
 * deadline; the commits that now resolve. A fetch whose output Python cannot decode defers after
 * it ran: it wrote objects only, so Python's run finds them and skips that fetch.
 */
export function ensureCommitsLocal(
  ports: LocalGitPorts,
  repoDir: string,
  item: ForgeItem | undefined,
  shas: readonly PyJson[],
  options: FetchOptions = {},
): Set<string> {
  const git = localGit(ports, repoDir);
  const missing: string[] = [];
  for (const raw of shas) {
    if (typeof raw !== "string") continue;
    const sha = raw.toLowerCase();
    if (isCommitSha(sha) && !missing.includes(sha) && reviewCommit(git, sha) === undefined)
      missing.push(sha);
  }
  const fetched = new Set<string>();
  if (missing.length === 0 || missing.length > AUTO_FETCH_MAX_SHAS || item === undefined)
    return fetched;
  const remote = firstForgeRemote(ports, repoDir, item.repo);
  if (remote === null || remote === "") return fetched;
  const cap = fetchCap(options.timeout ?? null);
  const env = { ...ports.env, GIT_TERMINAL_PROMPT: "0" };
  /** One fetch; false once the deadline has passed. */
  const fetch = (what: string): boolean => {
    let left: number;
    try {
      left = remainingDeadline(ports, options.deadline ?? null, cap) ?? cap;
    } catch (error) {
      if (error instanceof DeadlineExpired) return false;
      throw error;
    }
    markForge();
    const run = runGit(ports.exec, [...FETCH, remote, what], {
      cwd: repoDir,
      env,
      keepEnv: INHERITED,
      timeoutMs: left * 1000,
    });
    decoded(run);
    return true;
  };
  for (const sha of missing) {
    if (!fetch(sha)) break;
    if (reviewCommit(git, sha) !== undefined) {
      fetched.add(sha);
      continue;
    }
    if (!pullHead(sha, item, options)) continue;
    if (!fetch(`refs/pull/${item.itemId}/head`)) break;
    if (reviewCommit(git, sha) !== undefined) fetched.add(sha);
  }
  return fetched;
}
