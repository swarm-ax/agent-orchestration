// First-parent base-merge chain verification and `--merge-from` request handling:
// ports `_merge_chain`, `_merge_review_endpoints`, `_verify_merge_tree`, `_remerge_empty`,
// `_verify_review_merge_chain`, `_full_merge_review_error` (`orch_merge_review.py`) and
// `_merge_request` (`orch_review_rounds.py`) 1-for-1 from Python.
import { isAbsolute } from "node:path";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { isolatedMergeTree, type Exec } from "../../core/git-checkout.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { LandArgs } from "../landing/command.ts";
import { MergeChainVerificationError, PyValueError } from "../landing/forge/errors.ts";
import type { Row } from "./projection.ts";
import { isCommitSha, reviewCommit, uniqueMergeBase, type Git } from "./refs.ts";
import { inputRef, reviewFixCommand } from "./round-commands.ts";

export { MergeChainVerificationError, PyValueError, inputRef, isCommitSha };
export { reviewCommit, uniqueMergeBase };
export type { Git, Row };
export type CommitRange = readonly [base: string, head: string];
export type Env = Readonly<Record<string, string | undefined>>;
type MergeChainOptions = Readonly<{ allowLeading?: boolean; allowDivergent?: boolean }>;
type MergeChainResult = Readonly<{
  merges: readonly CommitRange[];
  trailing: boolean;
  leading: string;
}>;

export const REMERGE_FLAGS: readonly string[] = (
  "--remerge-diff --no-color --no-ext-diff --no-textconv --no-renames --binary " +
  "--full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none"
).split(" ");

const WS = pythonRegex(String.raw`\s+`);
const GIT_VERSION = pythonRegex(String.raw`\Agit version (\d+)\.(\d+)`);
const TRAILING_NL = pythonRegex(String.raw`\n+\Z`);
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fail(msg: string): never {
  throw new PyValueError(msg);
}
const shlex = (parts: readonly string[]): string => parts.map(shellQuote).join(" ");
const pySplit = (t: string): string[] => (strip(t) === "" ? [] : strip(t).split(WS));
const splitLines = (t: string): string[] => {
  if (t === "") return [];
  const p = t.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  return p[p.length - 1] === "" ? p.slice(0, -1) : p;
};
const SHOW_EXTRA = ["--no-notes", "--no-show-signature", "--format="];
const NO_EXTRA = { delta: null, rebase: null, resolves: [] as const };
const fullCmd = (a: LandArgs, dir: string, repo: string, ref: string, [base, head]: CommitRange) =>
  reviewFixCommand(a, { repoDir: dir, repo, ref, base, head, ...NO_EXTRA });

/** `_linear_delta` (`orch_review_deltas.py`): strict linear single-parent chain from `start` to `end`. */
export function linearDelta(git: Git, start: string, end: string): boolean {
  const res = git(["rev-list", "--first-parent", "--parents", `${start}..${end}`]);
  if (res.code !== 0) return false;
  const commits = splitLines(res.text).map(pySplit);
  const last = commits[commits.length - 1];
  return last?.[last.length - 1] === start && commits.every((c) => c.length === 2);
}

/** `_merge_update` (`orch_merge_review.py`): `cur[1]` directly merges `(old[1], cur[0])`. */
export function mergeUpdate(git: Git, old: CommitRange, cur: CommitRange): boolean {
  if ([old[0], old[1], cur[0], cur[1]].some((s) => !isCommitSha(s))) return false;
  const res = git(["rev-list", "--parents", "-n", "1", cur[1]]);
  const p = pySplit(res.text);
  if (res.code !== 0 || p.length !== 3 || p[0] !== cur[1] || p[1] !== old[1] || p[2] !== cur[0])
    return false;
  return (
    git(["merge-base", "--is-ancestor", old[0], old[1]]).code === 0 &&
    git(["merge-base", "--is-ancestor", old[0], cur[0]]).code === 0
  );
}

function checkHistory(git: Git, dir: string, old: CommitRange, cur: CommitRange, fetch: string) {
  const res = git(["rev-parse", "--is-shallow-repository"]);
  const shallow = strip(res.text);
  if (res.code !== 0 || (shallow !== "true" && shallow !== "false"))
    fail(`cannot verify repository history in ${dir}; repair it and run ${fetch}`);
  if (shallow === "true")
    fail(
      `cannot verify ${old[1]}..${cur[1]} in a shallow checkout; run ${shlex(["git", "-C", dir, "fetch", "--unshallow"])}`,
    );
  for (const sha of [old[0], old[1], cur[0], cur[1]])
    if (reviewCommit(git, sha) === undefined)
      fail(`cannot verify commit ${sha}; restore it in ${dir} with ${fetch}`);
}

function walkCommits(
  commits: readonly (readonly string[])[],
  oldHead: string,
  targetBase: string,
  allowLeading: boolean,
  isAnc: (ancestor: string, tip: string) => boolean,
): MergeChainResult {
  let [prior, leading, trailing] = [oldHead, oldHead, false];
  const merges: CommitRange[] = [];
  for (const [sha = "", ...parents] of commits) {
    if (parents.length === 1 && parents[0] === prior) {
      if (allowLeading && merges.length === 0) leading = sha;
      else trailing = true;
      prior = sha;
      continue;
    }
    if (trailing) fail(`cannot chain merge ${sha} after unreviewed commit ${prior}`);
    if (parents.length !== 2 || parents[0] !== prior)
      fail(
        `cannot chain merge history at ${sha}; expected a two-parent merge directly after the reviewed or chained head ${prior}`,
      );
    const second = parents[1] ?? "";
    if (!isAnc(second, targetBase))
      fail(
        `cannot chain merge ${sha}; second parent ${second} is not reachable from ${targetBase}`,
      );
    merges.push([second, sha]);
    prior = sha;
  }
  return { merges, trailing, leading };
}

/** `_merge_chain` (`orch_merge_review.py`): read the first-parent merge path and ordinary commits. */
export function mergeChain(
  git: Git,
  dir: string,
  old: CommitRange,
  cur: CommitRange,
  opts: MergeChainOptions = {},
): MergeChainResult {
  const [allowLeading, allowDivergent] = [opts.allowLeading === true, opts.allowDivergent === true];
  const fetch = shlex(["git", "-C", dir, "fetch", "--all"]);
  checkHistory(git, dir, old, cur, fetch);
  const empty: MergeChainResult = { merges: [], trailing: false, leading: old[1] };
  if (allowDivergent && old[0] !== cur[0] && linearDelta(git, cur[0], cur[1])) return empty;
  const res = git(["rev-list", "--first-parent", "--parents", "--reverse", `${old[1]}..${cur[1]}`]);
  if (res.code !== 0) fail(`cannot read parents in ${old[1]}..${cur[1]}; run ${fetch}`);
  const commits = splitLines(res.text).map(pySplit);
  if (!commits.some((c) => c.length >= 3)) return empty;
  const isAnc = (ancestor: string, tip: string): boolean => {
    const rc = git(["merge-base", "--is-ancestor", ancestor, tip]).code;
    if (rc > 1 || rc < 0) fail(`cannot verify ancestry of ${ancestor} in ${tip}; run ${fetch}`);
    return rc === 0;
  };
  if (!isAnc(old[1], cur[1])) {
    if (allowDivergent) return empty;
    fail(`${old[1]} is not an ancestor of ${cur[1]}`);
  }
  for (const tip of [old[1], cur[0]])
    if (!isAnc(old[0], tip))
      fail(
        `cannot chain the reviewed range ${old[0]}..${old[1]}; its base ${old[0]} is not reachable from ${tip}`,
      );
  return walkCommits(commits, old[1], cur[0], allowLeading, isAnc);
}

function requireMergeChainGit(git: Git, sha: string): void {
  const ver = git(["--version"]);
  const m = ver.code === 0 ? GIT_VERSION.exec(ver.text) : null;
  if (m === null) return;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  if (major < 2 || (major === 2 && minor < 38))
    fail(`cannot verify merge ${sha} with ${strip(ver.text)}; upgrade to Git 2.38 or newer`);
}

/** `_verify_merge_tree` (`orch_merge_review.py`): isolated `* merge=text` merge-tree proof. */
export function verifyMergeTree(git: Git, dir: string, sha: string, env?: Env, exec?: Exec): void {
  const rev = git(["rev-parse", `${sha}^1`, `${sha}^2`, `${sha}^{tree}`]);
  const obj = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const [ids, objects] = [pySplit(rev.text), obj.text.replace(TRAILING_NL, "")];
  const ok = rev.code === 0 && ids.length === 3 && ids.every(isCommitSha) && obj.code === 0;
  if (!ok || !isAbsolute(objects) || objects.includes("\n"))
    fail(`cannot resolve the parents, tree or object store for merge ${sha} in ${dir}`);
  const [first = "", second = "", recorded = ""] = ids;
  const fmt = recorded.length === 64 ? "sha256" : "sha1";
  const res = isolatedMergeTree(objects, fmt, first, second, env, exec);
  if (!res.ok) fail(`cannot prepare an isolated merge-tree check for merge ${sha} in ${dir}`);
  if (res.code === 1)
    fail(`merge-tree found conflicts between ${first} and ${second} for merge ${sha}`);
  if (res.code !== 0) {
    requireMergeChainGit(git, sha);
    fail(
      `cannot compute the tree of merge ${sha} from ${first} and ${second}; use Git 2.38 or newer with both parent histories available`,
    );
  }
  if (strip(res.stdout) !== recorded)
    fail(`merge-tree from ${first} and ${second} does not match tree ${recorded} of merge ${sha}`);
}

/** `_remerge_empty` (`orch_merge_review.py`): true iff remerge-diff is empty and merge-tree matches. */
export function remergeEmpty(git: Git, dir: string, sha: string, env?: Env, exec?: Exec): boolean {
  const cmd = ["git", "--no-replace-objects", "show", ...REMERGE_FLAGS, sha, "--"];
  const res = git(["show", ...REMERGE_FLAGS, ...SHOW_EXTRA, sha, "--"]);
  let [rc, diff] = [res.code, ""];
  if (rc === 0) {
    try {
      diff = UTF8_FATAL.decode(res.stdoutBytes);
    } catch {
      rc = 1;
    }
  }
  if (rc !== 0) {
    requireMergeChainGit(git, sha);
    fail(`cannot verify merge ${sha} in ${dir}; restore its Git objects and rerun ${shlex(cmd)}`);
  }
  if (diff !== "") return false;
  verifyMergeTree(git, dir, sha, env, exec);
  return true;
}

/** `_full_merge_review_error` (`orch_merge_review.py`): full-range review action + diagnostic. */
export function fullMergeReviewError(
  a: LandArgs,
  dir: string,
  repo: string,
  ref: string,
  cur: CommitRange,
  exc: Error | string,
  landing = false,
): MergeChainVerificationError {
  const diag = typeof exc === "string" ? exc : exc.message;
  const review = `review the full range ${cur[0]}..${cur[1]} and record it with: ${fullCmd(a, dir, repo, ref, cur)}`;
  return new MergeChainVerificationError(landing ? `${diag}; ${review}` : review, diag);
}

/** `_merge_review_endpoints` (`orch_merge_review.py`): source with leading commits + final merge. */
export function mergeReviewEndpoints(
  git: Git,
  dir: string,
  old: CommitRange,
  cur: CommitRange,
): readonly [CommitRange, CommitRange] {
  if (old[0] === old[1] || cur[0] === cur[1])
    fail("use two nonempty committed ranges for merge review");
  const { merges, leading } = mergeChain(git, dir, old, cur, { allowLeading: true });
  const last = merges[merges.length - 1];
  if (last === undefined || last[0] !== cur[0])
    fail(
      `cannot use --merge-from for ${old[1]}..${cur[1]}; expected a first-parent merge of base ${cur[0]}`,
    );
  return [[old[0], leading], last];
}

/** `_verify_review_merge_chain` (`orch_merge_review.py`): verify prefix merges are automatic. */
export function verifyReviewMergeChain(
  git: Git,
  dir: string,
  old: CommitRange,
  cur: CommitRange,
  a: LandArgs,
  row: Row | null,
  env?: Env,
): Set<string> {
  try {
    const { merges, trailing } = mergeChain(git, dir, old, cur);
    const last = merges[merges.length - 1];
    if (last === undefined || last[0] !== cur[0] || last[1] !== cur[1] || trailing)
      fail(
        `cannot use --merge-from at ${cur[1]}; expected the final merge of base ${cur[0]} after the reviewed head ${old[1]}`,
      );
    const prefix = new Set(merges.slice(0, -1).map(([, sha]) => sha));
    for (const [, sha] of merges)
      if (!remergeEmpty(git, dir, sha, env) && prefix.has(sha))
        fail(`review merge resolution ${sha} before recording ${cur[1]}`);
    return prefix;
  } catch (error) {
    if (error instanceof PyValueError && row !== null)
      throw fullMergeReviewError(a, dir, String(row.repo), String(row.ref), cur, error);
    throw error;
  }
}

/** `_merge_request` (`orch_review_rounds.py`): returns rewritten `[old_base, old_head]` or error. */
export function mergeRequest(
  git: Git,
  dir: string,
  rec: Row,
  a: LandArgs,
): readonly [unknown, unknown] | string {
  const [old, req]: [CommitRange, CommitRange] = [
    [String(rec.old_base), String(rec.old_head)],
    [String(rec.base), String(rec.head)],
  ];
  const [repo, ref] = [String(rec.repo), String(rec.ref)];
  let endpoints: readonly [CommitRange, CommitRange];
  try {
    endpoints = mergeReviewEndpoints(git, dir, old, req);
  } catch (error) {
    if (error instanceof PyValueError) throw fullMergeReviewError(a, dir, repo, ref, req, error);
    throw error;
  }
  const [source, mergeRange] = endpoints;
  if (mergeRange[0] !== req[0] || mergeRange[1] !== req[1])
    return `review the merge and subsequent commits with a full review: ${fullCmd(a, dir, repo, ref, req)}`;
  const oldBase: unknown = source[0];
  const oldHead: unknown = source[1];
  return [oldBase, oldHead];
}
