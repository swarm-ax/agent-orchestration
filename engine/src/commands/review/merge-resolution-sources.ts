// Merge-resolution source traversal, pending merge-resolution delta recovery advice,
// and full-review-after-target-merges verification: ports `_merge_evidence_ok`,
// `_clean_merge_reviews`, `_reviewed_merge_sources`, `_pending_merge_resolutions`,
// `_record_merge_resolution_advice` (`orch_merge_review.py`) and
// `_full_review_after_target_merges` (`orch_review_receipts.py`).
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { strip } from "../../core/yaml.ts";
import type { LandArgs } from "../landing/command.ts";
import {
  linearDelta,
  mergeChain,
  mergeUpdate,
  PyValueError,
  REMERGE_FLAGS,
  type CommitRange,
  type Git,
  type Row,
} from "./merge-chain.ts";
import { blocks, rebaseReviewCommand, rKey, truthy, type Options } from "./range-delta-git.ts";
import { reviewRowShape } from "./resolutions.ts";

type PendingCtx = {
  readonly git: Git;
  readonly repoDir: string;
  readonly commandArgs: LandArgs;
};
type Edge = readonly [CommitRange, CommitRange];

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const cmpRange = (a: CommitRange, b: CommitRange): number =>
  a[0] !== b[0] ? cmpStr(a[0], b[0]) : cmpStr(a[1], b[1]);

const linearMergeTail = (git: Git, merge: string, head: string): boolean =>
  merge === head || linearDelta(git, merge, head);

/** `_merge_evidence_ok` (`orch_merge_review.py`). */
function mergeEvidenceOk(row: Row, options?: Options, n = 1): boolean {
  if (
    row.scope !== "merge-resolution" ||
    Object.hasOwn(row, "unexecuted") ||
    truthy(row._implementer_run) ||
    row.dirty !== false ||
    !reviewRowShape(row)
  )
    return false;
  return options === undefined ? row.result === "clean" : !blocks(row, n, options);
}

/** `_clean_merge_reviews` (`orch_merge_review.py`). */
function cleanMergeReviews(verified: readonly Row[], options?: Options): Row[] {
  return verified.filter((row) =>
    mergeEvidenceOk(row, options, typeof row._cap_round === "number" ? row._cap_round : 1),
  );
}

/** `_reviewed_merge_sources` (`orch_merge_review.py`): follow verified merge edges back from `current`. */
export function reviewedMergeSources(
  git: Git,
  current: CommitRange,
  verified: readonly Row[],
  opts: {
    readonly options?: Options | undefined;
    readonly planned?: readonly Edge[] | undefined;
  } = {},
): Set<string> {
  const [base, head] = current;
  const destinations = new Map<string, CommitRange>();
  const edges = new Map<string, Set<string>>();
  const addEdge = (dest: CommitRange, src: CommitRange) => {
    const dk = rKey(dest[0], dest[1]);
    destinations.set(dk, dest);
    let set = edges.get(dk);
    if (set === undefined) {
      set = new Set<string>();
      edges.set(dk, set);
    }
    set.add(rKey(src[0], src[1]));
  };
  for (const row of cleanMergeReviews(verified, opts.options))
    addEdge([String(row.base), String(row.head)], [String(row.old_base), String(row.old_head)]);
  for (const [old, next] of opts.planned ?? []) addEdge(next, old);
  const pending: string[] = [];
  destinations.forEach((dest, dk) => {
    if (dest[0] === base && linearMergeTail(git, dest[1], head)) pending.push(dk);
  });
  const sources = new Set<string>();
  while (pending.length > 0) {
    const dk = pending.pop() ?? "";
    for (const srcKey of edges.get(dk) ?? []) {
      if (!sources.has(srcKey)) {
        sources.add(srcKey);
        pending.push(srcKey);
      }
    }
  }
  return sources;
}

/** `_record_merge_resolution_advice` (`orch_merge_review.py`). */
function recordMergeResolutionAdvice(
  a: LandArgs,
  repoDir: string,
  repo: string,
  ref: string,
  source: CommitRange,
  destination: CommitRange,
): string {
  const [base, merge] = destination;
  const show = ["git", "-C", repoDir, "--no-replace-objects", "show", ...REMERGE_FLAGS, merge, "--"]
    .map(shellQuote)
    .join(" ");
  const record = rebaseReviewCommand(a, {
    repoDir,
    repo,
    ref,
    old: source,
    base,
    head: merge,
    author: null,
    merge: true,
  });
  return `review the merge resolution with ${show}; record with ${record}`;
}

function unreviewedRouteEdges(
  git: Git,
  repoDir: string,
  source: CommitRange,
  current: CommitRange,
  reviewed: ReadonlySet<string>,
): Edge[] | undefined {
  let route: readonly CommitRange[];
  try {
    route = mergeChain(git, repoDir, source, current, { allowDivergent: true }).merges;
  } catch (error) {
    if (error instanceof PyValueError) return undefined;
    throw error;
  }
  const last = route.at(-1);
  if (last === undefined || last[0] !== current[0] || !linearMergeTail(git, last[1], current[1]))
    return undefined;
  const prevs: CommitRange[] = [source, ...route];
  const missing: Edge[] = [];
  for (let i = 0; i < route.length; i++) {
    const next = route[i] as CommitRange;
    if (!reviewed.has(rKey(next[0], next[1]))) missing.push([prevs[i] as CommitRange, next]);
  }
  return missing;
}

/** `_pending_merge_resolutions` (`orch_merge_review.py`). */
export function pendingMergeResolutions(
  ctx: PendingCtx,
  row: Row,
  current: CommitRange,
  sources: readonly CommitRange[],
  verified: readonly Row[],
  options?: Options,
): { readonly steps: readonly string[]; readonly covered: ReadonlySet<string> } {
  if (sources.length === 0) return { steps: [], covered: new Set<string>() };
  const [repo, ref] = [String(row.repo), String(row.ref)];
  const unique = new Map<string, CommitRange>();
  for (const s of sources) unique.set(rKey(s[0], s[1]), s);
  const clean = cleanMergeReviews(verified, options);
  const reviewed = new Set<string>(clean.map((r) => rKey(r.base, r.head)));
  const plannedEdges: Edge[] = [];
  const steps: string[] = [];
  const covered = new Set<string>();
  for (const source of [...unique.values()].sort(cmpRange)) {
    const sk = rKey(source[0], source[1]);
    if (covered.has(sk)) continue;
    const missing = unreviewedRouteEdges(ctx.git, ctx.repoDir, source, current, reviewed);
    if (missing === undefined) continue;
    const future = reviewedMergeSources(ctx.git, current, clean, {
      options,
      planned: [...plannedEdges, ...missing],
    });
    if (!future.has(sk)) continue;
    for (const [old, next] of missing) {
      steps.push(recordMergeResolutionAdvice(ctx.commandArgs, ctx.repoDir, repo, ref, old, next));
      reviewed.add(rKey(next[0], next[1]));
    }
    plannedEdges.push(...missing);
    for (const k of future) covered.add(k);
  }
  return { steps, covered };
}

const automaticMerge = (git: Git, old: CommitRange, cur: CommitRange): boolean => {
  if (!mergeUpdate(git, old, cur)) return false;
  const res = git(["show", ...REMERGE_FLAGS, "--format=", cur[1], "--"]);
  return res.code === 0 && strip(res.text) === "";
};

const changedPaths = (git: Git, start: string, end: string): Set<string> => {
  const res = git([
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    start,
    end,
    "--",
  ]);
  return res.code === 0 ? new Set(res.stdout.split("\0").filter((p) => p !== "")) : new Set();
};

/** `_full_review_after_target_merges` (`orch_review_receipts.py`). */
export function fullReviewAfterTargetMerges(
  git: Git,
  repoDir: string,
  source: CommitRange,
  examined: CommitRange,
): boolean {
  if (source[0] === examined[0]) return false;
  let chain: ReturnType<typeof mergeChain>;
  try {
    chain = mergeChain(git, repoDir, source, examined);
  } catch (error) {
    if (error instanceof PyValueError) return false;
    throw error;
  }
  const last = chain.merges.at(-1);
  if (last === undefined || !chain.trailing || last[0] !== examined[0]) return false;
  let previous = source;
  for (const step of chain.merges) {
    if (!automaticMerge(git, previous, step)) return false;
    previous = step;
  }
  const srcPaths = changedPaths(git, source[0], source[1]);
  const exPaths = changedPaths(git, examined[0], examined[1]);
  for (const path of changedPaths(git, previous[1], examined[1]))
    if (srcPaths.has(path) && exPaths.has(path)) return true;
  return false;
}
