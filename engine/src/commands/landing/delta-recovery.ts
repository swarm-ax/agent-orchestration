// Recovery for linear histories that the single-base walk cannot decide.
// A predecessor match and a contained range have different review commands.
import { family } from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { listed } from "./delta-ranges-evidence.ts";
import { ancestor, keyOf, within, type Range } from "./delta-ranges-match.ts";
import {
  byAuthor,
  deltaOf,
  indexedFinding,
  rangeOf,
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

// _first_review and _delta_predecessors. Only earlier exact rows extend a
// link. Intermediate findings inside a delta match by exact range alone.
function predecessors(w: DeltaWalk, direct: Set<number>) {
  const needed = new Set<string>();
  const links = new Map<string, Range>();
  const intermediate = new Set<string>();
  let first = Infinity;
  for (const [n, row] of [...w.rows].reverse()) {
    const range = rangeOf(row);
    const key = keyOf(range);
    if (!direct.has(n) && !needed.has(key)) continue;
    if (needed.has(key)) links.set(key, range);
    first = n;
    const delta = deltaOf(row);
    if (!delta) continue;
    const source = { base: delta.base, head: delta.from };
    if (!w.rows.some(([m, r]) => m < n && r.base === source.base && r.head === source.head))
      continue;
    needed.add(keyOf(source));
    const inner = w.commits({ base: delta.from, head: delta.head }, "--ancestry-path");
    for (const r of w.all)
      if (
        r.base === delta.base &&
        r.head !== delta.head &&
        indexedFinding(r) &&
        inner.has(String(r.head))
      )
        intermediate.add(keyOf(rangeOf(r)));
  }
  return { first, links, intermediate };
}

export function checkRecoveryHistory(
  w: DeltaWalk,
  matching: readonly Pair[],
  reason: string,
): void {
  if (!w.crossed && !w.all.some((r) => w.scoped(r.head))) defer(reason);
  // A prior explicit fix cannot affect a later qualifying full cutoff when
  // no matched review uses a delta or a fix. Never certify the fix itself.
  if (w.all.some((r) => listed(r).length)) {
    const last = w.all.at(-1);
    if (
      !last ||
      last.base !== w.target.base ||
      last.head !== w.target.head ||
      !full(w, last) ||
      !qualifier(w)(last) ||
      matching.some(([, r]) => deltaOf(r) !== undefined || listed(r).length > 0)
    )
      defer(reason);
  }
  if (
    w.paths.length ||
    !ancestor(w.from.git, w.target.base, w.target.head) ||
    w.commits(w.target, "--merges").size
  )
    defer(reason);
  for (const row of w.all) {
    const delta = deltaOf(row);
    if (row._rewritten === true || w.commits(rangeOf(row), "--merges").size) defer(reason);
    if (
      delta &&
      (delta.from === delta.head ||
        !ancestor(w.from.git, delta.from, delta.head) ||
        w.commits({ base: delta.from, head: delta.head }, "--merges").size)
    )
      defer(reason);
  }
}

// _pending scans backwards, including the current row before asking if it
// was superseded. On a linear target every nonempty subset ends on its ancestry.
function contained(w: DeltaWalk, matching: readonly Pair[], first: number) {
  const pending = new Set<number>();
  if (!w.all.some(indexedFinding)) return pending;
  const qualifies = qualifier(w);
  const exact = ([, r]: Pair) => r.base === w.target.base && r.head === w.target.head;
  const cutoff = matching.findLast((pair) => exact(pair) && full(w, pair[1]) && qualifies(pair[1]));
  const start = Math.max(first, cutoff?.[0] ?? 0);
  const target = w.commits(w.target);
  const reviews: ReadonlySet<string>[] = [];
  const direct = new Set(matching.map(([n]) => n));
  for (const [n, row] of [...w.rows].reverse()) {
    if (n <= start) break;
    const source = w.commits(rangeOf(row));
    if (!source.size || !within(source, target)) continue;
    if (full(w, row) && qualifies(row)) reviews.push(source);
    if (direct.has(n) || w.ready(row)) continue;
    if (!reviews.some((review) => within(source, review))) pending.add(n);
  }
  return pending;
}

export function recover(w: DeltaWalk, matching: readonly Pair[], beforeReplay: () => void): Row[] {
  const direct = new Set(matching.map(([n]) => n));
  const { first, links, intermediate } = predecessors(w, direct);
  const pending = contained(w, matching, first);
  const cutoff = matching.findLast(([, row]) => full(w, row));
  const result: Row[] = [];
  // A patch mismatch could leave a pass. Establish that continuation before
  // asking Git, unless a contained finding already guarantees a hold.
  if (links.size && !pending.size) beforeReplay();
  const related = new Map<string, boolean>();
  const matches = (range: Range) => {
    const key = keyOf(range);
    if (intermediate.has(key) || links.has(key)) return true;
    const known = related.get(key);
    if (known !== undefined) return known;
    const found = Array.from(links.values()).some(
      (link) =>
        preserves(w.from.git, range, link, false) || preserves(w.from.git, link, range, false),
    );
    related.set(key, found);
    return found;
  };
  for (const [n, row] of w.rows) {
    if (w.ready(row)) continue;
    if (pending.has(n)) {
      result.push({ ...row, _landing_target: [w.target.base, w.target.head] });
      continue;
    }
    if (
      cutoff &&
      n <= cutoff[0] &&
      (cutoff[1].result === "clean" ||
        !Object.hasOwn(row.finding_classes ?? {}, "regression-vs-base"))
    )
      continue;
    if (matches(rangeOf(row))) result.push(row);
  }
  return result;
}
