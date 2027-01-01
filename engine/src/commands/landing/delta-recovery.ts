// Recovery for linear histories that the single-base walk cannot decide.
// A predecessor match and a contained range have different review commands.
import { family } from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { listed } from "./delta-ranges-evidence.ts";
import { ancestor, keyOf, readOnly, within, type Range } from "./delta-ranges-match.ts";
import {
  byAuthor,
  deltaOf,
  indexedFinding,
  rangeOf,
  type Delta,
  type DeltaWalk,
  type Pair,
} from "./delta-ranges-walk.ts";
import { PyValueError } from "./forge/errors.ts";
import { loadCat } from "./node-review-context.ts";
import { preserves } from "./replay-probe.ts";
import { receiptFor } from "./review-authors.ts";

type Row = rev.Row;

// _last_full_review. A clean verdict can itself block for follow-ups or redesign.
function full(w: DeltaWalk, row: Row): boolean {
  if (deltaOf(row) || rev.truthy(row._implementer_run)) return false;
  if (row.result === "clean") return true;
  const classes = Object.keys(row.finding_classes ?? {});
  return (
    row.result === "findings" &&
    w.ready(row) &&
    Number(row._cap_round) >= w.options.max_rounds &&
    classes.length === 1 &&
    classes[0] === "follow-up" &&
    rev.identifiedReviewRun(row)
  );
}

// _contained_fix_qualifier for full reviews. No delta link or fix is being certified here.
function qualifier(w: DeltaWalk) {
  const { pol, pre, entries } = w.from;
  if (!entries) return defer("scoped predecessor qualification");
  const receipt = receiptFor(pol.lp, entries, () => defer("scoped predecessor qualification"));
  const read = (range: Range) => {
    try {
      return receipt(range.base, range.head);
    } catch (error) {
      if (!(error instanceof PyValueError)) throw error;
      return defer("conflicting scope on a contributing range");
    }
  };
  const enclosing = read(w.target);
  return (row: Row) => {
    if (byAuthor(row)) return false;
    const own = read(rangeOf(row));
    const author = Object.keys(own).length ? own : enclosing;
    if (!pol.lp.required && !Object.keys(author).length) return true;
    if (row.role !== "reviewer") return false;
    if (author.role !== "implementer" && author.role !== "orchestrator") return false;
    const catalog = loadCat(pre);
    const name = family(rev.receiptModel(catalog, author));
    if (name === undefined) return false;
    if (name === row.family && row.relation === "same-family")
      return defer("scoped predecessor qualification");
    return rev.qualifyingReview([row], [row], catalog, author, name) !== undefined;
  };
}

export type AuthorPass = {
  readonly check: (reviews: readonly Pair[]) => void;
  readonly asks: boolean;
};

export type RecoveryPlan = {
  readonly direct: ReadonlySet<number>;
  readonly start: number;
  readonly qualifiedFull: ReadonlySet<number>;
  readonly hasIndexed: boolean;
  readonly pending?: ReadonlySet<number>;
};

// _first_review (orch_review_containment.py): earliest linked review, independent of cutoff.
function firstReview(w: DeltaWalk, direct: ReadonlySet<number>): number {
  const needed = new Set<string>();
  let first = Infinity;
  for (const [n, row] of [...w.rows].reverse()) {
    const key = keyOf(rangeOf(row));
    if (!direct.has(n) && !needed.has(key)) continue;
    first = n;
    const delta = deltaOf(row);
    if (!delta) continue;
    const source = { base: delta.base, head: delta.from };
    if (w.rows.some(([m, r]) => m < n && r.base === source.base && r.head === source.head))
      needed.add(keyOf(source));
  }
  return first;
}

// Git-free qualification pass matching _pending (orch_review_containment.py) before Git reads.
function containedPlan(w: DeltaWalk, matching: readonly Pair[], direct: ReadonlySet<number>) {
  const hasIndexed = w.all.some(indexedFinding);
  const qualifiedFull = new Set<number>();
  if (!hasIndexed) return { start: Infinity, qualifiedFull, hasIndexed, possiblePending: false };
  const first = firstReview(w, direct);
  const qualifies = qualifier(w);
  const exact = ([, r]: Pair) => r.base === w.target.base && r.head === w.target.head;
  const cutoff = matching.findLast((pair) => exact(pair) && full(w, pair[1]) && qualifies(pair[1]));
  const start = Math.max(first, cutoff?.[0] ?? 0);
  let possiblePending = false;
  for (const [n, row] of [...w.rows].reverse()) {
    if (n <= start) break;
    if (full(w, row) && qualifies(row)) qualifiedFull.add(n);
    if (!direct.has(n) && !w.ready(row)) possiblePending = true;
  }
  return { start, qualifiedFull, hasIndexed, possiblePending };
}

function innerFindings(w: DeltaWalk, span: Delta, before: number): Row[] {
  const candidates = w.rows.filter(
    ([m, r]) =>
      m < before &&
      r.base === span.base &&
      r.head !== span.from &&
      r.head !== span.head &&
      indexedFinding(r),
  );
  if (candidates.length === 0) return [];
  const inner = w.commits({ base: span.from, head: span.head }, "--ancestry-path");
  return candidates.flatMap(([, r]) => (inner.has(String(r.head)) ? [r] : []));
}

// _delta_review_requirements(..., historical=True) when no row on the chain has resolves.
function hasHistoricalFinding(w: DeltaWalk, n: number, delta: Delta): boolean {
  const heads = new Set<string>([delta.from]);
  const spans: Delta[] = [delta];
  for (const [m, prior] of [...w.rows].reverse()) {
    if (m >= n || prior.base !== delta.base || !heads.has(String(prior.head))) continue;
    const span = deltaOf(prior);
    if (!span) continue;
    heads.add(span.from);
    spans.push(span);
  }
  for (const span of spans) for (const r of innerFindings(w, span, n)) heads.add(String(r.head));
  return w.rows.some(
    ([m, r]) => m < n && r.base === delta.base && heads.has(String(r.head)) && !w.ready(r),
  );
}

// _delta_predecessors (orch_review_range_evidence.py). Only earlier exact rows extend a
// link. Intermediate findings inside a delta match by exact range alone.
function predecessors(w: DeltaWalk, direct: ReadonlySet<number>, cutoff: number) {
  const reached = new Map<string, boolean>();
  const links = new Map<string, Range>();
  const intermediate = new Set<string>();
  for (const [n, row] of [...w.rows].reverse()) {
    const via = reached.get(keyOf(rangeOf(row)));
    if (!direct.has(n) && via === undefined) continue;
    const delta = deltaOf(row);
    if (!delta) continue;
    const source = { base: delta.base, head: delta.from };
    if (!w.rows.some(([m, r]) => m < n && r.base === source.base && r.head === source.head))
      continue;
    const later = via === true;
    if (!indexedFinding(row) && n < cutoff && !later && hasHistoricalFinding(w, n, delta)) continue;
    const sourceKey = keyOf(source);
    links.set(sourceKey, source);
    reached.set(sourceKey, reached.get(sourceKey) === true || later || n > cutoff);
    for (const r of innerFindings(w, delta, Infinity)) intermediate.add(keyOf(rangeOf(r)));
  }
  return { links, intermediate };
}

function sureReadyReviews(w: DeltaWalk, matching: readonly Pair[]): readonly Pair[] {
  if (!matching.every(([, r]) => w.ready(r))) return [];
  return matching.filter(([n, r]) => {
    const d = deltaOf(r);
    return (
      !d ||
      (w.covers(d.base, d.from, n) && !w.rows.some(([, p]) => p.base === d.base && !w.ready(p)))
    );
  });
}

function hasCachedMerge(w: DeltaWalk): boolean {
  const merged = (range: Range) => (w.cached(range, "--merges")?.size ?? 0) > 0;
  return (
    merged(w.target) ||
    w.all.some((row) => {
      const d = deltaOf(row);
      return merged(rangeOf(row)) || (d !== undefined && merged({ base: d.from, head: d.head }));
    })
  );
}

function checkExplicitFixes(w: DeltaWalk, matching: readonly Pair[], reason: string): void {
  if (!w.all.some((r) => listed(r).length)) return;
  const last = w.all.at(-1);
  const bad =
    !last ||
    last.base !== w.target.base ||
    last.head !== w.target.head ||
    !full(w, last) ||
    matching.some(([, r]) => deltaOf(r) !== undefined || listed(r).length > 0);
  if (bad || !qualifier(w)(last)) defer(reason);
}

function checkLinearRanges(w: DeltaWalk, reason: string): void {
  if (w.commits(w.target, "--merges").size || !ancestor(w.from.git, w.target.base, w.target.head))
    defer(reason);
  const targetCommits = w.cached(w.target);
  for (const row of w.all) {
    const range = rangeOf(row),
      cachedRow = w.cached(range);
    const inTarget =
      targetCommits !== undefined && cachedRow !== undefined && within(cachedRow, targetCommits);
    if (!inTarget && w.commits(range, "--merges").size) defer(reason);
    const d = deltaOf(row);
    if (!d) continue;
    if (w.commits({ base: d.from, head: d.head }, "--merges").size) defer(reason);
    if (!ancestor(w.from.git, d.from, d.head)) defer(reason);
  }
}

export function checkRecoveryHistory(
  w: DeltaWalk,
  matching: readonly Pair[],
  reason: string,
  authorPass: AuthorPass,
): RecoveryPlan {
  const bad = (r: Row) => r._rewritten === true || deltaOf(r)?.from === r.head;
  if ((!w.crossed && !w.all.some((r) => w.scoped(r.head))) || w.paths.length || w.all.some(bad))
    defer(reason);
  checkExplicitFixes(w, matching, reason);
  const direct = new Set(matching.map(([n]) => n));
  const { start, qualifiedFull, hasIndexed, possiblePending } = containedPlan(w, matching, direct);
  const sure = authorPass.asks ? sureReadyReviews(w, matching) : [];
  const willDeferPass = sure.length > 0 && !sure.every(([, r]) => byAuthor(r));
  if (willDeferPass && !possiblePending) authorPass.check(sure);
  if (hasCachedMerge(w)) defer(reason);
  const plan: RecoveryPlan = { direct, start, qualifiedFull, hasIndexed };
  let pending: ReadonlySet<number> | undefined;
  if (willDeferPass && possiblePending) {
    pending = contained(w, plan);
    if (pending.size === 0) authorPass.check(sure);
  }
  checkLinearRanges(w, reason);
  return pending ? { ...plan, pending } : plan;
}

// _pending scans backwards, including the current row before asking if it
// was superseded. On a linear target every nonempty subset ends on its ancestry.
function contained(w: DeltaWalk, plan: RecoveryPlan) {
  const pending = new Set<number>();
  if (!plan.hasIndexed) return pending;
  const target = w.commits(w.target);
  const fullRanges: Range[] = [];
  let reviews: ReadonlySet<string>[] | undefined;
  const addReview = (range: Range, out: ReadonlySet<string>[]) => {
    const c = w.commits(range);
    if (c.size && within(c, target)) out.push(c);
  };
  for (const [n, row] of [...w.rows].reverse()) {
    if (n <= plan.start) break;
    const isReview = plan.qualifiedFull.has(n);
    const isOpen = !plan.direct.has(n) && !w.ready(row);
    if (isReview) {
      if (reviews) addReview(rangeOf(row), reviews);
      else fullRanges.push(rangeOf(row));
    }
    if (!isOpen) continue;
    const source = w.commits(rangeOf(row));
    if (!source.size || !within(source, target)) continue;
    if (!reviews) {
      reviews = [];
      for (const r of fullRanges) addReview(r, reviews);
    }
    if (!reviews.some((review) => within(source, review))) pending.add(n);
  }
  return pending;
}

const superseded = (cutoff: Pair | undefined, n: number, row: Row): boolean =>
  cutoff !== undefined &&
  n <= cutoff[0] &&
  (cutoff[1].result === "clean" || !Object.hasOwn(row.finding_classes ?? {}, "regression-vs-base"));

// Sound read-only check: returns false only when no replay can match `range` to any link.
function mayMatchLinks(git: rev.Git, range: Range, links: readonly Range[]): boolean {
  const { git: read, asked } = readOnly(git);
  const one = (link: Range) =>
    preserves(read, range, link, true, true) || preserves(read, link, range, true, true);
  return links.some(one) || asked();
}

function checkPreReplayMerges(
  w: DeltaWalk,
  cutoff: Pair | undefined,
  pending: ReadonlySet<number>,
  links: ReadonlyMap<string, Range>,
  intermediate: ReadonlySet<string>,
  related: Map<string, boolean>,
): void {
  const linkList = Array.from(links.values());
  for (const [n, row] of w.rows) {
    if (
      w.ready(row) ||
      row.base === w.target.base ||
      row.head === w.target.head ||
      !rev.resolutionTarget(row)
    )
      continue;
    const isPending = pending.has(n);
    if (!isPending && superseded(cutoff, n, row)) continue;
    if (!w.commits({ base: String(row.head), head: w.target.head }, "--merges").size) continue;
    const range = rangeOf(row),
      key = keyOf(range);
    if (isPending || intermediate.has(key) || links.has(key)) defer("inherited merge recovery");
    if (related.get(key) === false) continue;
    if (related.get(key) === true || mayMatchLinks(w.from.git, range, linkList))
      defer("inherited merge recovery");
    related.set(key, false);
  }
}

export function recover(
  w: DeltaWalk,
  matching: readonly Pair[],
  plan: RecoveryPlan,
  reviewsBlocking: boolean,
  beforeReplay: () => void,
): Row[] {
  const cutoff = matching.findLast(([, row]) => full(w, row));
  const { links, intermediate } = predecessors(w, plan.direct, cutoff?.[0] ?? 0);
  const pending = plan.pending ?? contained(w, plan);
  if (links.size && !pending.size) beforeReplay();
  const related = new Map<string, boolean>();
  const linkList = Array.from(links.values());
  if (linkList.length && !reviewsBlocking)
    checkPreReplayMerges(w, cutoff, pending, links, intermediate, related);
  const matches = (range: Range) => {
    const key = keyOf(range);
    if (intermediate.has(key) || links.has(key)) return true;
    const known = related.get(key);
    if (known !== undefined) return known;
    const one = (link: Range) =>
      preserves(w.from.git, range, link, false) || preserves(w.from.git, link, range, false);
    const found = linkList.some(one);
    related.set(key, found);
    return found;
  };
  const result: Row[] = [];
  for (const [n, row] of w.rows) {
    if (w.ready(row)) continue;
    if (pending.has(n)) result.push({ ...row, _landing_target: [w.target.base, w.target.head] });
    else if (!superseded(cutoff, n, row) && matches(rangeOf(row))) result.push(row);
  }
  return result;
}
