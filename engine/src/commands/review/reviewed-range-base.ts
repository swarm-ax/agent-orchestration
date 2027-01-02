// Base resolution and unverified-base refusals for `reviewedRange`:
// `_fetched_default_tips` / `resolve_review_base` (orch_landing_preflight.py) and
// `review_merge_base` / `_unverified_review_base` / `_review_base_retry` (orch_review_inputs.py).
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { strip } from "../../core/yaml.ts";
import { optStr, orchCommand } from "../landing/command.ts";
import { parseForgeItem } from "../landing/forge-item.ts";
import { checkoutForgeRemotes } from "../landing/forge/remotes.ts";
import { remoteNames } from "../landing/target-facts.ts";
import { truthy, type Row } from "./projection.ts";
import { isCommitSha, reviewCommit, type Git } from "./refs.ts";
import { Defer } from "./report-text.ts";
import { reviewFixCommand } from "./round-commands.ts";

/**
 * A promisor remote: Python's git fetches an object the checkout lacks; the checkout's never does.
 * git also counts a remote with a partial clone filter as one.
 */
export function promisor(git: Git): boolean {
  const remotes = git([
    "config",
    "--get-regexp",
    String.raw`^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$`,
  ]);
  return remotes.code === 0 && strip(remotes.stdout) !== "";
}

/** `_landing_merge_base`: the one merge base of `tip` and `head`, else undefined. */
function mergeBase(git: Git, tip: string, head: string): string | undefined {
  const result = git(["merge-base", "--all", tip, head]);
  const base = strip(result.text);
  return result.code === 0 && isCommitSha(base) ? base : undefined;
}

/** `_fetched_default_tips(core, root, ForgeItem.parse(discoverRef))`. */
function fetchedDefaultTips(git: Git, discoverRef: string): Map<string, string> {
  const item = parseForgeItem(discoverRef);
  const remotes =
    item !== undefined ? checkoutForgeRemotes(git, item.repo, remoteNames(git)) : ["origin"];
  const tips = new Map<string, string>();
  for (const remote of remotes) {
    const prefix = `refs/remotes/${remote}/`;
    const sym = git(["symbolic-ref", "--quiet", `${prefix}HEAD`]);
    const ref = strip(sym.text);
    if (sym.code !== 0 || !ref.startsWith(prefix)) continue;
    const rev = git(["rev-parse", "--verify", `${ref}^{commit}`]);
    const tip = strip(rev.text);
    if (rev.code === 0 && isCommitSha(tip) && !tips.has(tip)) tips.set(tip, remote);
  }
  return tips;
}

/** `_review_base_retry(core, a, root, base, head, delta=...)`. */
function reviewBaseRetry(
  a: Row,
  root: string,
  base: string | undefined,
  head: string,
  delta?: string,
): string {
  const rawRef = optStr(a, "ref");
  const ref = rawRef !== undefined && rawRef !== "" ? rawRef : "ITEM";
  const repo = optStr(a, "repo") ?? "";
  if (!truthy(a.text_only)) {
    return reviewFixCommand(a, {
      repoDir: root,
      repo,
      ref,
      base: base ?? null,
      head,
      delta: delta ?? null,
      rebase: null,
      resolves: [],
    });
  }
  const args = ["--repo-dir", root, "--ref", ref, "--text-only", "--head", head];
  if (delta !== undefined) args.push("--delta-from", delta);
  if (repo !== "") args.push("--repo", repo);
  if (base !== undefined) args.push("--base", base);
  const command = orchCommand(a, "review-round", args, ["assets", "catalog", "ledger"]);
  return base !== undefined ? command : `${command} --base "$REVIEW_BASE"`;
}

/** `_unverified_review_base(core, a, root, base, head, resolved, tip)`. */
function unverifiedReviewBase(
  git: Git,
  a: Row,
  root: string,
  base: string,
  head: string,
  merged: string | undefined,
  tip: string | undefined,
): string {
  const targetBase = tip !== undefined ? mergeBase(git, tip, head) : undefined;
  let reason: string;
  if (merged === undefined) {
    reason = `no unique merge-base for ${base}..${head}`;
  } else if (tip === undefined) {
    reason = `cannot verify --base ${base} against a unique fetched target tip (merge-base ${merged})`;
  } else {
    reason = `--base ${base} is outside the fetched target history at ${tip} (merge-base ${merged})`;
  }
  if (merged === undefined || tip === undefined) {
    const shallow = git(["rev-parse", "--is-shallow-repository"]);
    const flag = shallow.code === 0 && strip(shallow.text) === "true" ? "--unshallow" : "--all";
    const fetch = ["git", "-C", root, "fetch", flag].map(shellQuote).join(" ");
    reason += `; run ${fetch}`;
  }
  if (targetBase === undefined) reason += "; set REVIEW_BASE to the verified target merge-base";
  const delta = reviewCommit(git, optStr(a, "delta_from")) ?? base;
  if (truthy(a.text_only))
    return `${reason}; run ${reviewBaseRetry(a, root, targetBase, head, delta)}`;
  const full = reviewBaseRetry(a, root, targetBase, head);
  const interdiff = reviewBaseRetry(a, root, targetBase, head, delta);
  return (
    `${reason}; after reviewing the full target range run ${full}; ` +
    `if the review covered only ${delta}..${head} and the prior review is recorded, run ${interdiff}`
  );
}

export type BaseResolution =
  | { readonly ok: true; readonly base: string }
  | { readonly ok: false; readonly error: string };

/**
 * `review_merge_base`: resolves `base` against `tip` (or the unique fetched default tip when
 * `tip` is absent) or returns Python's `_unverified_review_base` refusal message.
 */
export function resolveReviewedBase(
  git: Git,
  a: Row,
  root: string | undefined,
  base: string,
  head: string,
  tip: string | undefined,
): BaseResolution {
  if (tip !== undefined && !isCommitSha(tip)) throw new Defer("the target tip is not a SHA");
  const merged = mergeBase(git, base, head);
  if (tip === undefined && merged === base) return { ok: true, base };
  let targetTip = tip;
  if (targetTip === undefined) {
    const tips = fetchedDefaultTips(git, optStr(a, "ref") ?? "");
    if (tips.size === 1) targetTip = tips.keys().next().value;
  }
  const onTarget =
    targetTip !== undefined &&
    (base === targetTip || git(["merge-base", "--is-ancestor", base, targetTip]).code === 0);
  if (merged !== undefined && (onTarget || merged === base)) return { ok: true, base: merged };
  if (promisor(git)) throw new Defer("Python's git fetches the commit from the promisor remote");
  const displayRoot = root ?? optStr(a, "repo_dir");
  if (displayRoot === undefined || displayRoot === "")
    throw new Defer("the base cannot be verified against the target");
  return {
    ok: false,
    error: unverifiedReviewBase(git, a, displayRoot, base, head, merged, targetTip),
  };
}
