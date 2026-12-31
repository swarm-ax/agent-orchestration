// land-check over delta histories (orch_review_deltas.py, orch_review_ranges.py).
import * as rev from "../review/entry.ts";
import { deltaResolutionIssues } from "../review/range-delta-git.ts";
import { emptyDeltaAction } from "../review/range-diff-git.ts";
import { defer } from "./complex-ref.ts";
import { checkAuthors, type PassCheck } from "./delta-ranges-authors.ts";
import { emptyDelta, listed } from "./delta-ranges-evidence.ts";
import { checkRanges, inheritedFindings } from "./delta-ranges-inherited.ts";
import {
  DeltaWalk,
  deltaOf,
  found,
  rangeOf,
  runOf,
  unresolved,
  type Pair,
} from "./delta-ranges-walk.ts";
import type { RC } from "./node-reviews.ts";
import { LandingAdviceError } from "./review-evidence.ts";
export { automatic, preserves } from "./replay-probe.ts";
export {
  classifyRows,
  directMerge,
  hasEvidence,
  matcherGit,
  strict,
} from "./delta-ranges-evidence.ts";
type Row = rev.Row;
type Context = { rc: RC; walk: DeltaWalk; lines: string[] };
type Pending = { pair: Pair; runs: string[] | null };
type Fix = { base?: string; head?: string; from?: string; resolves?: string[]; amend?: string };

const argsOf = (rc: RC) => ({ ...rc.a, cmd: "review-round" });
function fixCommand({ rc }: Context, { base, head, from, resolves = [], amend }: Fix): string {
  const { repo, ref } = rc.pol.lp;
  const at = { repo: repo ?? "", ref, repoDir: rc.pre.repoDir, base, head };
  return rev.reviewFixCommand(argsOf(rc), { ...at, delta: from, rebase: null, resolves }, amend);
}
/** `empty_delta_resolution_action`: the full review that a delta unable to resolve `runs` needs. */
function fullReview({ rc, walk, lines }: Context, row: Row, runs: readonly string[]): void {
  const targets = walk.rows.filter(([, r]) => runs.includes(runOf(r)) && rev.resolutionTarget(r));
  emptyDelta(rc.git, String(row.delta_from), String(row.head));
  const context = { git: rc.git, repoDir: rc.pre.repoDir, commandArgs: argsOf(rc) };
  const message = emptyDeltaAction(context, row, targets, walk.options, walk.all);
  if (message === undefined) return;
  const full = message.split("verify the fixes with a full review: ").slice(1).join("");
  throw new LandingAdviceError(message, [full], lines);
}
/** `_delta_review_action`. */
function advise(c: Context, { pair, runs }: Pending): never {
  const { walk, lines } = c;
  const [n, row] = pair;
  const [range, from] = [rangeOf(row), String(row.delta_from)];
  if (!runs) {
    const full = fixCommand(c, { ...range });
    const action = `restore the review of ${from} or review the full range and record with ${full}`;
    throw new LandingAdviceError(action, [full], lines);
  }
  fullReview(c, row, runs);
  const command = fixCommand(c, { ...range, from, resolves: runs });
  let action = `re-review ${from}..${range.head} for ${runs.join(", ")} and record with ${command}`;
  const missing = runs.filter((id) => !listed(row).includes(id));
  const resolvable = ([m, r]: Pair) =>
    m < n && rev.resolutionTarget(r) && rev.resolutionIssue(row, r, m, walk.options) === undefined;
  const ids = new Set(walk.rows.filter(resolvable).map(([, r]) => r.run_id));
  const run = !rev.truthy(row._implementer_run) && typeof row.run_id === "string" ? row.run_id : "";
  const source = run !== "" && rev.resolutionSourceReady(row, n, walk.options);
  if (source && missing.length > 0 && missing.every((id) => ids.has(id))) {
    const amend = fixCommand(c, { resolves: missing, amend: run });
    action = `if review ${run} verified ${missing.join(", ")}, amend with ${amend}; otherwise ${action}`;
  }
  throw new LandingAdviceError(action, [command], lines);
}
/** `_needs_pending_delta`: whether the reviews that stand alone leave the pending delta to decide. */
function decides({ rc, walk }: Context, eligible: readonly Pair[], { pair, runs }: Pending) {
  const row = pair[1];
  if (eligible.length === 0) return true;
  if (runs !== null && eligible.every(([, r]) => runs.includes(runOf(r)))) {
    if (emptyDelta(rc.git, String(row.delta_from), String(row.head))) return true;
    const open = eligible.map(([, r]) => r);
    return deltaResolutionIssues(rc.git, rc.pre.repoDir, row, open, walk.all).length > 0;
  }
  // Only a qualified wider review can replace same-head fixes that cannot qualify.
  const fix = ([, r]: Pair) => deltaOf(r) !== undefined && listed(r).length > 0;
  const asks = () =>
    walk.scoped(row.head, ...eligible.map(([, r]) => r.head)) ||
    walk.rows.some(([, r]) => r.role === "implementer");
  if (eligible.every(fix) && asks()) defer("competing delta qualification");
  return false;
}
/** `_landing_delta_reviews`. */
function deltaReviews(c: Context, matching: readonly Pair[]): Pair[] {
  const { walk } = c;
  const eligible: Pair[] = [];
  let pending: Pending | undefined;
  for (const pair of matching) {
    const [n, row] = pair;
    const delta = deltaOf(row);
    if (!delta || !walk.ready(row)) eligible.push(pair);
    else if (!walk.covers(delta.base, delta.from, n)) pending = { pair, runs: null };
    else {
      const runs = walk.needs(n, delta);
      if (runs.every((run) => listed(row).includes(run))) eligible.push(pair);
      else pending = { pair, runs };
    }
  }
  if (pending && decides(c, eligible, pending)) advise(c, pending);
  return unresolved(eligible);
}
/** `_landing_stale_review` for a review of the same base; another base needs a range-diff. */
function stale(c: Context, { base, head }: DeltaWalk["target"]): never {
  const { rc, walk, lines } = c;
  const heads = walk.rows
    .filter(([, r]) => r.base === base)
    .map(([, r]) => String(r.head))
    .reverse();
  const follows = (sha: string) => rc.git(["merge-base", "--is-ancestor", sha, head]).code === 0;
  const covered = (sha: string) => walk.covers(base, sha);
  const from = heads.find((sha) => covered(sha) && follows(sha)) ?? heads.find(covered);
  if (from === undefined || rev.truthy(rc.pol.lp.options["text_only_paths"]))
    return defer("stale delta history");
  lines.push(`review evidence: stale ${base}..${from}`);
  const resolves = walk.needs(Infinity, { base, from, head });
  const { repo, ref } = rc.pol.lp;
  if (resolves.length > 0)
    fullReview(c, { base, head, delta_from: from, repo: repo ?? "", ref }, resolves);
  const command = fixCommand(c, { base, head, from, resolves });
  const action = `re-review the delta ${from}..${head} and record with ${command}`;
  throw new LandingAdviceError(action, [command], lines);
}
type Result = { reviews: Pair[]; inheritedFindings: Row[]; head: string; lines: string[] };
/** The decision of one walk. Each defer that only a later step would raise comes from here too. */
function decide(c: Context, matching: readonly Pair[], checkPass: PassCheck): Result {
  const { walk, lines } = c;
  const { target } = walk;
  if (matching.length === 0) return stale(c, target);
  const inherited = inheritedFindings(walk, matching, target);
  const reviews = deltaReviews(c, matching);
  if (reviews.every(([, row]) => walk.ready(row))) {
    // The recovery command of an inherited finding reads its landing target (full-ranges.ts).
    if (inherited.some((r) => r._landing_target === undefined))
      defer("finding outside delta history");
    if (inherited.some((r) => recoversMerge(walk, r))) defer("inherited merge recovery");
    if (inherited.length === 0) checkPass(reviews);
  }
  return { reviews, inheritedFindings: inherited, head: target.head, lines };
}
/** Whether full-ranges.ts leaves the recovery of an inherited finding across a merge to Python. */
function recoversMerge(walk: DeltaWalk, row: Row): boolean {
  const { base, head } = walk.target;
  if (row.base === base || row.head === head || !rev.resolutionTarget(row)) return false;
  return walk.commits({ base: String(row.head), head }, "--merges").size > 0;
}
/** The most combinations of replay answers that one landing tries. */
const MAX_GUESSES = 32;
/** Try every replay answer before the lock, without running a replay. */
function foresee({ rc, walk, lines }: Context, matching: readonly Pair[], checkPass: PassCheck) {
  const guesses = walk.facts.guess();
  let tries = 0;
  do {
    if (++tries > MAX_GUESSES) defer("too many replay answers");
    try {
      decide({ rc, walk, lines: [...lines] }, matching, checkPass);
    } catch (err) {
      if (!(err instanceof LandingAdviceError)) throw err;
    }
  } while (guesses.next());
  walk.facts.guesses = undefined;
}
/** Bound reviews times findings and resolutions before comparing their ranges. */
const MAX_REVIEWS = 64;
const MAX_PAIRS = 1_000;
/** Count even repeated graph queries against the pre-lock budget. */
const MAX_CALLS = 400;
export function checkSize(rows: readonly Row[], legacy?: RC["pol"]["lp"]["legacyItem"]): boolean {
  if (!rows.some((r) => (!legacy || r.ref !== legacy.ref) && rev.truthy(r.delta_from)))
    return false;
  const marks = rows.reduce((sum, row) => sum + (found(row) ? 1 : 0) + listed(row).length, 0);
  if (rows.length > MAX_REVIEWS || rows.length * marks > MAX_PAIRS) defer("long delta history");
  return true;
}
function bounded(git: rev.Git): rev.Git {
  let calls = 0;
  const reads = new Map<string, ReturnType<rev.Git>>();
  return (args, input) => {
    if (++calls > MAX_CALLS) defer("long delta history");
    const key = JSON.stringify(args);
    const result = reads.get(key) ?? git(args, input);
    const graph = args[0] === "merge-base" || args[0] === "rev-parse";
    if (result.code === 0 && (graph || args[1] === "--parents")) reads.set(key, result);
    return result;
  };
}
export function landing(
  from: RC,
  rows: readonly Row[],
  matching: readonly Pair[],
  target: DeltaWalk["target"],
  lines: string[],
  probe: boolean,
): Result {
  const probeDelta = checkSize(rows, from.pol.lp.legacyItem) && probe;
  const rc = { ...from, git: probeDelta ? bounded(from.git) : from.git };
  if (rows.some((r) => typeof (r.run_id ?? "") !== "string")) defer("missing delta run");
  const { o, pre, pol, git, entries } = rc;
  const walk = new DeltaWalk({ o, pre, pol, git, entries }, rows, target);
  const checkPass = checkAuthors({ ...rc }, walk, matching, lines);
  checkRanges(walk, matching);
  if (probeDelta) foresee({ rc, walk, lines }, matching, checkPass);
  return decide({ rc, walk, lines }, matching, checkPass);
}
