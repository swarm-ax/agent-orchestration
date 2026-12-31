// `_inherited_review_findings` (orch_review_range_evidence.py) and orch_review_containment.py.
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { listed } from "./delta-ranges-evidence.ts";
import { keyOf, mayMatch, readOnly, within, type Range } from "./delta-ranges-match.ts";
import type { DeltaWalk, Pair } from "./delta-ranges-walk.ts";
import { deltaOf, found, rangeOf, runOf, unresolved } from "./delta-ranges-walk.ts";

type Row = rev.Row;
type Source = { range: Range; established: boolean; skipped: boolean };
const sorted = (rows: ReadonlyMap<number, Row>): Pair[] =>
  Array.from(rows).sort(([a], [b]) => a - b);

/** `_last_full_review`: a clean full review, or an identified one with only follow-ups at the cap. */
function isFull(w: DeltaWalk, row: Row): boolean {
  if (deltaOf(row) || rev.truthy(row._implementer_run) || !rev.reviewRowShape(row)) return false;
  if (row.result !== "findings" || !w.ready(row)) return row.result === "clean";
  const classes = rev.isMap(row.finding_classes) ? Object.keys(row.finding_classes) : [];
  const capped = Number(row._cap_round) >= w.options.max_rounds;
  return capped && classes.join(" ") === "follow-up" && rev.identifiedReviewRun(row);
}
const lastFull = (w: DeltaWalk, pairs: readonly Pair[]): number =>
  Math.max(0, ...pairs.flatMap(([n, row]) => (isFull(w, row) ? [n] : [])));

/** `_delta_predecessors`. */
function predecessors(w: DeltaWalk, matching: readonly Pair[], cutoff: number) {
  const sources = new Map<string, Source>();
  const add = (range: Range, established: boolean, skipped: boolean) => {
    const key = String(skipped) + keyOf(range);
    const sure = established || sources.get(key)?.established === true;
    sources.set(key, { range, established: sure, skipped });
  };
  const pending = matching.map((pair) => ({ pair, established: true, later: false }));
  const seen = new Set<string>();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    let { established } = next;
    const [n, row] = next.pair;
    const [delta, key] = [deltaOf(row), [n, established, next.later].join(" ")];
    if (seen.has(key) || !delta || delta.from === delta.head) continue;
    seen.add(key);
    const { base, from } = delta;
    const earlier = w.earlier(n, { base, head: from });
    if (earlier.length === 0) continue;
    // A round with findings can expose predecessors even when it leaves work for a later delta.
    if (established || !found(row)) {
      if (w.needs(n, delta, true).some((run) => !listed(row).includes(run))) {
        if (!found(row) && n < cutoff && !next.later) continue;
        established = false;
      }
    }
    add({ base, head: from }, established, false);
    for (const head of w.between(n, delta)) add({ base, head }, established, true);
    const later = next.later || n > cutoff;
    for (const pair of earlier) pending.push({ pair, established, later });
  }
  return Array.from(sources.values());
}

/** `_inherited_delta_findings`. */
function deltaFindings(w: DeltaWalk, matching: readonly Pair[]): Pair[] {
  const cutoff = lastFull(w, matching);
  const sources = predecessors(w, matching, cutoff);
  const superseded = w.rows.find(([n]) => n === cutoff)?.[1].result === "clean";
  const [related, sure] = [new Map<number, Row>(), new Map<number, Row>()];
  const established = sources.some((s) => s.established && !s.skipped);
  for (const [n, row] of sources.length > 0 ? w.rows : []) {
    const [examined, ok] = [rangeOf(row), w.ready(row)];
    if (ok && listed(row).length === 0) continue;
    // A full review supersedes earlier findings. Only blocking findings carry forward.
    const classes = row.finding_classes;
    const regression = rev.isMap(classes) && Object.hasOwn(classes, "regression-vs-base");
    if (!ok && n <= cutoff && (!regression || superseded)) continue;
    const reaches = ({ range, skipped }: Source) =>
      skipped
        ? !ok && keyOf(examined) === keyOf(range)
        : w.facts.matches(examined, range) || (!ok && w.facts.matches(range, examined));
    const direct = ok && matching.some(([m]) => m === n);
    const certain = (direct && established) || sources.some((s) => s.established && reaches(s));
    if (certain) sure.set(n, row);
    if (certain || direct || sources.some((s) => !s.established && reaches(s))) related.set(n, row);
  }
  // Evidence reached only through rounds with unresolved findings cannot clear established holds.
  const open = new Map([...unresolved(sorted(sure)), ...unresolved(sorted(related))]);
  return sorted(open).filter(([, row]) => !w.ready(row));
}

/** `_first_review`: follow the deltas back to the original review. */
function firstReview(w: DeltaWalk, matching: readonly Pair[]): number {
  const direct = new Set(matching.map(([n]) => n));
  const needed = new Set<string>();
  let earliest = Infinity;
  for (const [n, row] of [...w.rows].reverse()) {
    if (!direct.has(n) && !needed.has(keyOf(rangeOf(row)))) continue;
    earliest = n;
    const delta = deltaOf(row);
    if (delta) needed.add(keyOf({ base: delta.base, head: delta.from }));
  }
  return earliest;
}

/** `_pending`: later findings on commits of the landing range that no wider review clears. */
function contained(w: DeltaWalk, matching: readonly Pair[], target: Range): Pair[] {
  const commits = (row: Row) => w.commits(rangeOf(row));
  const inside = (row: Row) => within(commits(row), w.commits(target));
  const first = firstReview(w, matching);
  const later = w.rows.filter(
    ([n, row]) => n > first && !w.ready(row) && !matching.some(([m]) => m === n),
  );
  const open = later.filter(([, row]) => commits(row).size > 0 && inside(row));
  if (open.length === 0) return [];
  const exact = matching.filter(
    ([, row]) =>
      keyOf(rangeOf(row)) === keyOf(target) && isFull(w, row) && w.qualifies(row, target),
  );
  const start = lastFull(w, exact);
  const clears = (fix: Row, row: Row) =>
    ((isFull(w, fix) && within(commits(row), commits(fix))) || listed(fix).includes(runOf(row))) &&
    inside(fix) &&
    w.qualifies(fix, target) &&
    w.kept(String(fix.head), target.head);
  // A fix that needs no author receipt decides before one that does.
  const fixes = [false, true].flatMap((x) => w.rows.filter(([, r]) => w.scoped(r.head) === x));
  return open.filter(
    ([n, row]) => n > start && !fixes.some(([m, fix]) => m > n && clears(fix, row)),
  );
}

export function inheritedFindings(w: DeltaWalk, matching: readonly Pair[], target: Range): Row[] {
  const open = new Map(deltaFindings(w, matching));
  for (const [n, row] of contained(w, matching, target))
    open.set(n, { ...row, _landing_target: [target.base, target.head] });
  return sorted(open).map(([, row]) => row);
}

/** Before any replay: leave to Python the merges and findings of other bases that need one. */
export function checkRanges(w: DeltaWalk, matching: readonly Pair[]): void {
  // A chained merge right after the reviewed head has a check of its own.
  const merged = matching.some(([, row]) => {
    const span = { base: String(row.delta_from), head: String(row.head) };
    const line = deltaOf(row) ? Array.from(w.commits(span, "--first-parent")) : [];
    return line.length > 0 && w.commits(span, "--merges").has(line.at(-1) ?? "");
  });
  if (merged && w.from.pol.lp.options["chain_automatic_merges"] !== false) defer("merge chain");
  // A finding carried from another base has no recovery command yet.
  const bases = [w.target.base, ...matching.map(([, row]) => String(row.base))];
  const owns = unresolved(w.rows).flatMap(([, row]) => {
    const own = rangeOf(row);
    if (w.ready(row) || bases.includes(own.base)) return [];
    return within(w.commits(own), w.commits(w.target)) ? [] : [own];
  });
  const may = (git: rev.Git) => owns.some((own) => w.links().some((l) => mayMatch(git, own, l)));
  const read = readOnly(w.from.git);
  // A match that only a replay could tell is Python's too.
  if (matching.length > 0 && (may(read.git) || read.asked())) defer("cross-base delta");
}
