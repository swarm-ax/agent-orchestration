// Recovery for linear histories that the single-base walk cannot decide.
// A predecessor match and a contained range have different review commands.
import { family } from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { listed } from "./delta-ranges-evidence.ts";
import { ancestor, keyOf, within, type Range } from "./delta-ranges-match.ts";
import * as wk from "./delta-ranges-walk.ts";
import { PyValueError } from "./forge/errors.ts";
import { loadCat } from "./node-review-context.ts";
import { gitCmd, preserves } from "./replay-probe.ts";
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
  const deferScope = () => defer("scoped predecessor qualification");
  if (!entries) return deferScope();
  const receipt = receiptFor(pol.lp, entries, deferScope);
  const read = ({ base, head }: Range) => {
    try {
      return receipt(base, head);
    } catch (e) {
      if (!(e instanceof PyValueError)) throw e;
      return defer("conflicting scope on a contributing range");
    }
  };
  const enclosing = read(w.target);
  return (row: Row) => {
    if (byAuthor(row)) return false;
    const own = read(rangeOf(row));
    const author = Object.keys(own).length ? own : enclosing;
    if (!pol.lp.required && !Object.keys(author).length) return true;
    if (
      row.role !== "reviewer" ||
      (author.role !== "implementer" && author.role !== "orchestrator")
    )
      return false;
    const cat = loadCat(pre);
    const name = family(rev.receiptModel(cat, author));
    if (name === undefined) return false;
    if (name === row.family && row.relation === "same-family") deferScope();
    return rev.qualifyingReview([row], [row], cat, author, name) !== undefined;
  };
}
export type AuthorPass = { check: (reviews: readonly Pair[]) => void; asks: boolean };
export type RecoveryPlan = {
  direct: ReadonlySet<number>;
  start: number;
  qualifiedFull: ReadonlySet<number>;
  hasIndexed: boolean;
  reason: string;
  check: () => void;
  git: rev.Git;
};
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
  if (!hasIndexed) return { start: Infinity, qualifiedFull, hasIndexed };
  const [first, qualifies] = [firstReview(w, direct), qualifier(w)];
  const cutoff = matching.findLast(([, r]) => exactTarget(w, r) && full(w, r) && qualifies(r));
  const start = Math.max(first, cutoff?.[0] ?? 0);
  for (const [n, row] of [...w.rows].reverse()) {
    if (n <= start) break;
    if (full(w, row) && qualifies(row)) qualifiedFull.add(n);
  }
  return { start, qualifiedFull, hasIndexed };
}
function innerFindings(w: DeltaWalk, s: Delta, before: number): Row[] {
  const keep = ([m, r]: Pair) =>
    m < before && r.base === s.base && r.head !== s.from && r.head !== s.head && indexedFinding(r);
  const candidates = w.rows.filter(keep);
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
    if (!span) continue;
    heads.add(span.from);
    spans.push(span);
  }
  for (const span of spans) for (const r of innerFindings(w, span, n)) heads.add(String(r.head));
  const isReq = ([m, r]: Pair) =>
    m < n && r.base === delta.base && heads.has(String(r.head)) && !w.ready(r);
  return w.rows.some(isReq);
}
// _delta_predecessors (orch_review_range_evidence.py). Only earlier exact rows extend a link.
function predecessors(w: DeltaWalk, direct: ReadonlySet<number>, cutoff: number) {
  const reached = new Map<string, boolean>(),
    links = new Map<string, Range>(),
    intermediate = new Set<string>();
  for (const [n, row] of [...w.rows].reverse()) {
    const via = reached.get(keyOf(rangeOf(row)));
    const delta = direct.has(n) || via !== undefined ? deltaOf(row) : undefined;
    if (!delta) continue;
    const source = { base: delta.base, head: delta.from };
    if (!w.rows.some(([m, r]) => m < n && r.base === source.base && r.head === source.head))
      continue;
    const later = via === true;
    if (!indexedFinding(row) && n < cutoff && !later && hasHistoricalFinding(w, n, delta)) continue;
    const key = keyOf(source);
    links.set(key, source);
    reached.set(key, reached.get(key) === true || later || n > cutoff);
    for (const r of innerFindings(w, delta, Infinity)) intermediate.add(keyOf(rangeOf(r)));
  }
  return { links, intermediate };
}
function sureReadyReviews(w: DeltaWalk, matching: readonly Pair[]): readonly Pair[] {
  if (!matching.every(([, r]) => w.ready(r))) return [];
  const ok = ([n, r]: Pair) => {
    const d = deltaOf(r);
    const cleanBase = (b: string) => !w.rows.some(([, p]) => p.base === b && !w.ready(p));
    return !d || (w.covers(d.base, d.from, n) && cleanBase(d.base));
  };
  return matching.filter(ok);
}
function hasCachedMerge(w: DeltaWalk): boolean {
  const m = (r: Range) => (w.cached(r, "--merges")?.size ?? 0) > 0;
  const rowM = (r: Row) => {
    const d = deltaOf(r);
    return m(rangeOf(r)) || (d !== undefined && m({ base: d.from, head: d.head }));
  };
  return m(w.target) || w.all.some(rowM);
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
  const check = () => {
    if (w.from.ledgerChanged?.() === true) defer(reason);
  };
  const git: rev.Git = (args, input) => {
    check();
    return w.from.git(args, input);
  };
  check();
  w.guardReads(check);
  return { check, git };
}
function groupByBase(w: DeltaWalk) {
  const byBase = new Map<string, Set<string>>([[w.target.base, new Set([w.target.head])]]);
  const seen = new Set<string>(),
    deltas: (readonly [string, string])[] = [];
  for (const row of w.all) {
    const [b, h, d] = [String(row.base), String(row.head), deltaOf(row)];
    const set = byBase.get(b) ?? new Set<string>();
    set.add(h);
    byBase.set(b, set);
    const k = d ? d.from + ".." + d.head : "";
    if (d && !seen.has(k)) {
      seen.add(k);
      deltas.push([d.from, d.head]);
    }
  }
  return { byBase, deltas };
}
function checkLinearRanges(
  w: DeltaWalk,
  git: rev.Git,
  byBase: ReadonlyMap<string, ReadonlySet<string>>,
  deltas: readonly (readonly [string, string])[],
  reason: string,
): void {
  const hasMerge = (args: string[]) => {
    const out = git(["rev-list", "--merges", "-1", ...args]);
    return out.code !== 0 || out.text.trim() !== "";
  };
  for (const base of byBase.keys()) {
    const set = byBase.get(base);
    const list = set ? Array.from(set) : [];
    if (list.every((head) => w.cached({ base, head }, "--merges")?.size === 0)) continue;
    if (hasMerge([...list, "^" + base])) defer(reason);
  }
  if (!ancestor(git, w.target.base, w.target.head)) defer(reason);
  for (const [from, head] of deltas) {
    if (w.cached({ base: from, head }, "--merges")?.size !== 0 && hasMerge([from + ".." + head]))
      defer(reason);
    if (!ancestor(git, from, head)) defer(reason);
  }
}
type PlanScope = Pick<RecoveryPlan, "start" | "direct" | "qualifiedFull">;
function uncachedAfter(w: DeltaWalk, p: PlanScope) {
  const keys = new Set<string>();
  for (const [n, row] of w.rows) {
    if (n <= p.start) continue;
    const open = !p.direct.has(n) && !w.ready(row);
    if (!open && !p.qualifiedFull.has(n)) continue;
    const r = rangeOf(row);
    if (!w.cached(r)) keys.add(keyOf(r));
  }
  return keys.size;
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
  const { byBase, deltas } = groupByBase(w);
  if (byBase.size > 3 || deltas.length > 3) defer(reason);
  const [from, head] = deltas[0] ?? [];
  const other = w.all.filter((r) => r.base !== w.target.base);
  const open = w.all.filter((r) => !w.ready(r) && r.head !== from && !exactTarget(w, r));
  const directDelta = matching.some(([, r]) => exactTarget(w, r) && deltaOf(r) !== undefined);
  const excluded =
    byBase.size > 2 ||
    deltas.length !== 1 ||
    head !== w.target.head ||
    matching.filter(([, r]) => deltaOf(r) !== undefined).length > 1 ||
    other.some(
      (r) =>
        !indexedFinding(r) || w.ready(r) || r.head === from || (r.head === head && r.base !== from),
    ) ||
    new Set(open.map((r) => keyOf(rangeOf(r)))).size > 1;
  if (directDelta && excluded) defer(reason);
  const { check, git } = guardRecovery(w, reason);
  checkExplicitFixes(w, matching, reason);
  const direct = new Set(matching.map(([n]) => n));
  const { start, qualifiedFull, hasIndexed } = containedPlan(w, matching, direct);
  const plan: RecoveryPlan = { direct, start, qualifiedFull, hasIndexed, reason, check, git };
  if (authorPass.asks) authorPass.check(sureReadyReviews(w, matching));
  const reads = hasIndexed ? uncachedAfter(w, plan) : 0;
  if (hasCachedMerge(w) || reads > (directDelta ? 2 : 4)) defer(reason);
  checkLinearRanges(w, git, byBase, deltas, reason);
  return plan;
}
// _pending scans backwards, including the current row before asking if it was superseded.
function contained(w: DeltaWalk, plan: RecoveryPlan) {
  const pending = new Set<number>();
  if (!plan.hasIndexed) return pending;
  const [target, fullRanges] = [w.commits(w.target), [] as Range[]];
  let reviews: ReadonlySet<string>[] | undefined;
  const add = (r: Range, out: ReadonlySet<string>[]) => {
    const c = w.commits(r);
    if (c.size && within(c, target)) out.push(c);
  };
  for (const [n, row] of [...w.rows].reverse()) {
    if (n <= plan.start) break;
    if (plan.qualifiedFull.has(n)) {
      if (reviews) add(rangeOf(row), reviews);
      else fullRanges.push(rangeOf(row));
    }
    if (plan.direct.has(n) || w.ready(row)) continue;
    const source = w.commits(rangeOf(row));
    if (!source.size || !within(source, target)) continue;
    if (!reviews) {
      reviews = [];
      for (const r of fullRanges) add(r, reviews);
    }
    if (!reviews.some((review) => within(source, review))) pending.add(n);
  }
  return pending;
}
const superseded = (cutoff: Pair | undefined, n: number, row: Row): boolean =>
  cutoff !== undefined &&
  n <= cutoff[0] &&
  (cutoff[1].result === "clean" || !Object.hasOwn(row.finding_classes ?? {}, "regression-vs-base"));
export type RecoveryWatch = {
  git: rev.Git;
  enter: (() => boolean) | undefined;
  finish: () => void;
};
export function watchRecovery(raw: rev.Git, moved?: () => boolean): RecoveryWatch {
  let [replayed, entered] = [false, false];
  const git: rev.Git = (args, input) => {
    const replay = args[0] === "merge-tree" || args.includes("--remerge-diff");
    if (entered && replay && !replayed) defer("recovery requires replay");
    const result = raw(args, input);
    replayed ||= replay;
    return result;
  };
  const enter = moved
    ? () => {
        entered = true;
        return !replayed && moved();
      }
    : undefined;
  const finish = () => {
    if (entered && !replayed && moved?.() === true) defer("ledger changed during recovery");
  };
  return { git, enter, finish };
}
// Read-only match: defers before any merge-tree replay or overlapping check-attr.
function probeOne(git: rev.Git, old: Range, next: Range, reason: string): boolean {
  const tree = (sha: string) => git(["rev-parse", sha + "^{tree}"]).text.trim();
  const adj =
    old.head === next.base &&
    ancestor(git, old.base, old.head) &&
    ancestor(git, next.base, next.head);
  if (adj) return tree(old.head) === tree(next.head);
  const read: rev.Git = (args, input) =>
    ["merge-tree", "check-attr"].includes(gitCmd(args)[0] ?? "") ? defer(reason) : git(args, input);
  return preserves(read, old, next, true, false);
}
export function recover(
  w: DeltaWalk,
  matching: readonly Pair[],
  plan: RecoveryPlan,
  beforeReplay: () => void,
): Row[] {
  const cutoff = matching.findLast(([, row]) => full(w, row));
  const { links, intermediate } = predecessors(w, plan.direct, cutoff?.[0] ?? 0);
  const pending = contained(w, plan);
  if (links.size && !pending.size) beforeReplay();
  const [related, linkList] = [new Map<string, boolean>(), Array.from(links.values())];
  const match = (r: Range, l: Range) =>
    probeOne(plan.git, r, l, plan.reason) || probeOne(plan.git, l, r, plan.reason);
  const matches = (range: Range) => {
    const key = keyOf(range);
    if (intermediate.has(key) || links.has(key)) return true;
    const known = related.get(key);
    if (known !== undefined) return known;
    if (related.size >= 4) defer(plan.reason);
    const found = linkList.some((l) => match(range, l));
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
