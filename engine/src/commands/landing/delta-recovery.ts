// Recovery for linear histories that the single-base walk cannot decide.
// A predecessor match and a contained range have different review commands.
import { family } from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { listed } from "./delta-ranges-evidence.ts";
import { ancestor, keyOf, readOnly, within, type Range } from "./delta-ranges-match.ts";
import * as wk from "./delta-ranges-walk.ts";
import { PyValueError } from "./forge/errors.ts";
import { loadCat } from "./node-review-context.ts";
import { preserves } from "./replay-probe.ts";
import { receiptFor } from "./review-authors.ts";

const { byAuthor, deltaOf, indexedFinding, rangeOf } = wk;
type Row = rev.Row;
type Delta = wk.Delta;
type DeltaWalk = wk.DeltaWalk;
type Pair = wk.Pair;
const exactTarget = (w: DeltaWalk, r: Row) => r.base === w.target.base && r.head === w.target.head;

// _last_full_review. A clean verdict can itself block for follow-ups or redesign.
function full(w: DeltaWalk, row: Row): boolean {
  if (deltaOf(row) || rev.truthy(row._implementer_run)) return false;
  if (row.result === "clean") return true;
  const keys = Object.keys(row.finding_classes ?? {});
  const capped = Number(row._cap_round) >= w.options.max_rounds && rev.identifiedReviewRun(row);
  return row.result === "findings" && w.ready(row) && capped && keys.join() === "follow-up";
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

export type AuthorPass = { check: (reviews: readonly Pair[]) => void; asks: boolean };
export type RecoveryPlan = {
  direct: ReadonlySet<number>;
  start: number;
  qualifiedFull: ReadonlySet<number>;
  hasIndexed: boolean;
  check: () => void;
  git: rev.Git;
  pending?: ReadonlySet<number>;
};

// _first_review (orch_review_containment.py): earliest linked review, independent of cutoff.
function firstReview(w: DeltaWalk, direct: ReadonlySet<number>): number {
  const needed = new Set<string>();
  let first = Infinity;
  for (const [n, row] of [...w.rows].reverse()) {
    if (!direct.has(n) && !needed.has(keyOf(rangeOf(row)))) continue;
    first = n;
    const d = deltaOf(row);
    if (d && w.rows.some(([m, r]) => m < n && r.base === d.base && r.head === d.from))
      needed.add(keyOf({ base: d.base, head: d.from }));
  }
  return first;
}

function containedPlan(w: DeltaWalk, matching: readonly Pair[], direct: ReadonlySet<number>) {
  const [hasIndexed, qualifiedFull] = [w.all.some(indexedFinding), new Set<number>()];
  if (!hasIndexed) return { start: Infinity, qualifiedFull, hasIndexed, possiblePending: false };
  const [first, qualifies] = [firstReview(w, direct), qualifier(w)];
  const cutoff = matching.findLast(([, r]) => exactTarget(w, r) && full(w, r) && qualifies(r));
  const start = Math.max(first, cutoff?.[0] ?? 0);
  let possiblePending = false;
  for (const [n, row] of [...w.rows].reverse()) {
    if (n <= start) break;
    if (full(w, row) && qualifies(row)) qualifiedFull.add(n);
    if (!direct.has(n) && !w.ready(row)) possiblePending = true;
  }
  return { start, qualifiedFull, hasIndexed, possiblePending };
}

function innerFindings(w: DeltaWalk, s: Delta, before: number): Row[] {
  const isInner = ([m, r]: Pair) =>
    m < before && r.base === s.base && r.head !== s.from && r.head !== s.head && indexedFinding(r);
  const candidates = w.rows.filter(isInner);
  if (!candidates.length) return [];
  const inner = w.commits({ base: s.from, head: s.head }, "--ancestry-path");
  return candidates.flatMap(([, r]) => (inner.has(String(r.head)) ? [r] : []));
}

// _delta_review_requirements(..., historical=True) when no row on the chain has resolves.
function hasHistoricalFinding(w: DeltaWalk, n: number, delta: Delta): boolean {
  const [heads, spans] = [new Set<string>([delta.from]), [delta]];
  for (const [m, prior] of [...w.rows].reverse()) {
    if (m >= n || prior.base !== delta.base || !heads.has(String(prior.head))) continue;
    const span = deltaOf(prior);
    if (span) {
      heads.add(span.from);
      spans.push(span);
    }
  }
  for (const span of spans) for (const r of innerFindings(w, span, n)) heads.add(String(r.head));
  return w.rows.some(
    ([m, r]) => m < n && r.base === delta.base && heads.has(String(r.head)) && !w.ready(r),
  );
}

// _delta_predecessors (orch_review_range_evidence.py). Only earlier exact rows extend a link.
function predecessors(w: DeltaWalk, direct: ReadonlySet<number>, cutoff: number) {
  const [reached, links, intermediate] = [
    new Map<string, boolean>(),
    new Map<string, Range>(),
    new Set<string>(),
  ];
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
  const covered = ([n, r]: Pair) => {
    const d = deltaOf(r);
    return (
      !d ||
      (w.covers(d.base, d.from, n) && !w.rows.some(([, p]) => p.base === d.base && !w.ready(p)))
    );
  };
  return matching.filter(covered);
}

function hasCachedMerge(w: DeltaWalk): boolean {
  const merged = (r: Range) => (w.cached(r, "--merges")?.size ?? 0) > 0;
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
    !exactTarget(w, last) ||
    !full(w, last) ||
    matching.some(([, r]) => deltaOf(r) !== undefined || listed(r).length > 0);
  if (bad || !qualifier(w)(last)) defer(reason);
}

function guardRecovery(w: DeltaWalk, reason: string) {
  let replayed = false;
  const check = () => {
    if (!replayed && w.from.ledgerChanged?.() === true) defer(reason);
  };
  const git: rev.Git = (args, input) => {
    check();
    if (args[0] === "merge-tree") replayed = true;
    return w.from.git(args, input);
  };
  check();
  w.guardReads(check);
  return { check, git };
}

function cachedContainedHold(w: DeltaWalk, matching: readonly Pair[], plan: RecoveryPlan) {
  const opens = w.rows.filter(([, r]) => !w.ready(r));
  const [open, m] = [opens[0], matching[0]?.[1]];
  if (
    !open ||
    !m ||
    opens.length !== 1 ||
    matching.length !== 1 ||
    plan.qualifiedFull.size ||
    !plan.hasIndexed
  )
    return undefined;
  const [n, row] = open;
  if (!exactTarget(w, m) || row.head !== w.target.head || n <= plan.start || plan.direct.has(n))
    return undefined;
  const [src, tgt] = [w.cached(rangeOf(row)), w.cached(w.target)];
  return src !== undefined && src.size > 0 && tgt !== undefined && within(src, tgt) ? n : undefined;
}

function checkLinearRanges(w: DeltaWalk, git: rev.Git, reason: string): void {
  if (w.commits(w.target, "--merges").size || !ancestor(git, w.target.base, w.target.head))
    defer(reason);
  const tgt = w.cached(w.target);
  for (const row of w.all) {
    const r = rangeOf(row),
      c = w.cached(r);
    const inTgt = tgt !== undefined && c !== undefined && within(c, tgt);
    if (!inTgt && w.commits(r, "--merges").size) defer(reason);
    const d = deltaOf(row);
    if (!d) continue;
    if (
      w.commits({ base: d.from, head: d.head }, "--merges").size ||
      !ancestor(git, d.from, d.head)
    )
      defer(reason);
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
  const { check, git } = guardRecovery(w, reason);
  checkExplicitFixes(w, matching, reason);
  const direct = new Set(matching.map(([n]) => n));
  const { start, qualifiedFull, hasIndexed, possiblePending } = containedPlan(w, matching, direct);
  const sure = authorPass.asks ? sureReadyReviews(w, matching) : [];
  const willDeferPass = sure.length > 0 && !sure.every(([, r]) => byAuthor(r));
  if (willDeferPass && !possiblePending) authorPass.check(sure);
  if (hasCachedMerge(w)) defer(reason);
  const plan: RecoveryPlan = { direct, start, qualifiedFull, hasIndexed, check, git };
  let pending: ReadonlySet<number> | undefined;
  if (willDeferPass && possiblePending) {
    pending = contained(w, plan);
    if (pending.size === 0) authorPass.check(sure);
  }
  const single = cachedContainedHold(w, matching, plan);
  if (single !== undefined) return { ...plan, pending: new Set([single]) };
  checkLinearRanges(w, git, reason);
  return pending ? { ...plan, pending } : plan;
}

// _pending scans backwards, including the current row before asking if it was superseded.
function contained(w: DeltaWalk, plan: RecoveryPlan) {
  const pending = new Set<number>();
  if (!plan.hasIndexed) return pending;
  const [target, fullRanges] = [w.commits(w.target), [] as Range[]];
  let reviews: ReadonlySet<string>[] | undefined;
  const addReview = (range: Range, out: ReadonlySet<string>[]) => {
    const c = w.commits(range);
    if (c.size && within(c, target)) out.push(c);
  };
  for (const [n, row] of [...w.rows].reverse()) {
    if (n <= plan.start) break;
    if (plan.qualifiedFull.has(n)) {
      if (reviews) addReview(rangeOf(row), reviews);
      else fullRanges.push(rangeOf(row));
    }
    if (plan.direct.has(n) || w.ready(row)) continue;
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

const anyLink = (git: rev.Git, r: Range, links: readonly Range[], probe: boolean) =>
  links.some((l) => preserves(git, r, l, probe, probe) || preserves(git, l, r, probe, probe));

function checkPreReplayMerges(
  w: DeltaWalk,
  git: rev.Git,
  c: {
    cutoff: Pair | undefined;
    pending: ReadonlySet<number>;
    links: ReadonlyMap<string, Range>;
    intermediate: ReadonlySet<string>;
    related: Map<string, boolean>;
  },
): void {
  const linkList = Array.from(c.links.values());
  const skip = (r: Row) =>
    w.ready(r) || r.base === w.target.base || r.head === w.target.head || !rev.resolutionTarget(r);
  for (const [n, row] of w.rows) {
    if (skip(row) || (!c.pending.has(n) && superseded(c.cutoff, n, row))) continue;
    if (!w.commits({ base: String(row.head), head: w.target.head }, "--merges").size) continue;
    const range = rangeOf(row),
      key = keyOf(range);
    if (c.pending.has(n) || c.intermediate.has(key) || c.links.has(key))
      defer("inherited merge recovery");
    if (c.related.get(key) === false) continue;
    const { git: read, asked } = readOnly(git);
    if (c.related.get(key) === true || anyLink(read, range, linkList, true) || asked())
      defer("inherited merge recovery");
    c.related.set(key, false);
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
  const [related, linkList] = [new Map<string, boolean>(), Array.from(links.values())];
  if (linkList.length && !reviewsBlocking)
    checkPreReplayMerges(w, plan.git, { cutoff, pending, links, intermediate, related });
  const matches = (range: Range) => {
    const key = keyOf(range);
    if (intermediate.has(key) || links.has(key)) return true;
    const known = related.get(key);
    if (known !== undefined) return known;
    const found = anyLink(plan.git, range, linkList, false);
    related.set(key, found);
    return found;
  };
  const result: Row[] = [];
  for (const [n, row] of w.rows) {
    if (w.ready(row)) continue;
    if (pending.has(n)) result.push({ ...row, _landing_target: [w.target.base, w.target.head] });
    else if (!superseded(cutoff, n, row) && matches(rangeOf(row))) result.push(row);
  }
  plan.check();
  return result;
}
