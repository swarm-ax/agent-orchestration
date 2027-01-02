// land-check over delta histories (orch_review_deltas.py, orch_review_ranges.py).
import * as rev from "../review/entry.ts";
import { deltaResolutionIssues } from "../review/range-delta-git.ts";
import { emptyDeltaAction } from "../review/range-diff-git.ts";
import { defer } from "./complex-ref.ts";
import { checkAuthors } from "./delta-ranges-authors.ts";
import { emptyDelta, listed } from "./delta-ranges-evidence.ts";
import { checkOpen } from "./delta-ranges-open.ts";
import { DeltaWalk, deltaOf, rangeOf, runOf, unresolved, type Pair } from "./delta-ranges-walk.ts";
import type { RC } from "./node-reviews.ts";
import { LandingAdviceError } from "./review-evidence.ts";
export { byAuthor } from "./delta-ranges-walk.ts";
export { watchRecovery } from "./delta-recovery.ts";
export { landingMergeChain } from "./merge-chain.ts";
export { automatic, preserves } from "./replay-probe.ts";
export {
  classifyRows,
  hasMerge,
  ownMerge,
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
  // A wider review can replace same-head fixes only when it qualifies.
  if (eligible.every(([, r]) => listed(r).length > 0)) defer("competing delta qualification");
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
export function landing(
  rc: RC,
  rows: readonly Row[],
  matching: readonly Pair[],
  target: DeltaWalk["target"],
  lines: string[],
  _probe: boolean,
  ledgerChanged?: () => boolean,
  mergeRange?: readonly [string, string],
): { reviews: Pair[]; inheritedFindings: Row[]; head: string; lines: string[] } {
  if (rows.some((r) => typeof (r.run_id ?? "") !== "string")) defer("missing delta run");
  const { o, pre, pol, git, entries } = rc;
  const walk = new DeltaWalk({ o, pre, pol, git, entries, ledgerChanged }, rows, target);
  const c = { rc, lines, walk };
  const authorPass = checkAuthors({ ...rc }, c.walk, matching, lines);
  if (matching.length === 0) defer("stale delta history");
  const mergeBase = mergeRange ? { base: mergeRange[0], head: mergeRange[1] } : undefined;
  const findings = checkOpen(c.walk, matching, authorPass, mergeBase);
  const reviews = deltaReviews(c, matching);
  const mayPass = () => {
    if (reviews.every(([, row]) => c.walk.ready(row))) authorPass.check(reviews);
  };
  const inherited = findings(mayPass);
  if (inherited.length === 0) mayPass();
  return { reviews, inheritedFindings: inherited, head: target.head, lines };
}
