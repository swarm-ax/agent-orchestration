// `_DeltaEvidence` (orch_review_deltas.py) over clean rows without range-diff scope: all verified.
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { listed, ready } from "./delta-ranges-evidence.ts";
import { keyOf, type Range, type Source } from "./delta-ranges-match.ts";

const { hasFullCoverage } = rev;
type Row = rev.Row;
export type Pair = readonly [number, Row];
export type Delta = { base: string; from: string; head: string };

const NON_CLEAN = new Set<unknown>(rev.REVIEW_RESULTS.slice(1));
export const indexedFinding = (row: Row): boolean => NON_CLEAN.has(row.result);
export const runOf = (row: Row): string => rev.runKey(row.run_id) ?? "";
export const rangeOf = (r: Row): Range => ({ base: String(r.base), head: String(r.head) });
export const byAuthor = (row: Row): boolean =>
  rev.truthy(row._implementer_run) || row.role === "implementer";
export function deltaOf(row: Row): Delta | undefined {
  const { base, head } = rangeOf(row);
  return rev.truthy(row.delta_from) ? { base, from: String(row.delta_from), head } : undefined;
}
/** `_unresolved_reviews`. */
export function unresolved(pairs: readonly Pair[]): Pair[] {
  const resolved = new Set(pairs.flatMap(([, row]) => listed(row)));
  return pairs.filter(([, row]) => !resolved.has(runOf(row)));
}
export class DeltaWalk {
  readonly all: readonly Row[];
  readonly rows: readonly Pair[];
  readonly options: rev.ReviewOptions;
  readonly paths: readonly string[];
  /** Whether a review has another base than the landing. */
  readonly crossed: boolean;
  readonly from: Source;
  private readonly known = new Map<string, ReadonlySet<string>>();
  private onRead: (() => void) | undefined;
  readonly target: Range;
  private readonly scopes: ReadonlySet<unknown> | undefined;

  constructor(from: Source, rows: readonly Row[], target: Range) {
    this.target = target;
    const authors = from.entries?.filter(([, r]) => r.get("event") === "implementation");
    if (authors) this.scopes = new Set<unknown>(authors.map(([, r]): unknown => r.get("head")));
    this.all = rows;
    this.crossed = rows.some((row) => row.base !== target.base);
    this.rows = rows.map((row, i): Pair => [i + 1, row]);
    this.options = from.pol.lp.options as unknown as rev.ReviewOptions;
    this.paths = (from.pol.lp.options as { text_only_paths?: string[] }).text_only_paths ?? [];
    this.from = from;
  }
  covers(base: string, head: string, n = Infinity): boolean {
    const earlier = this.rows.filter(([m]) => m < n).map(([m, row]): [unknown, Row] => [m, row]);
    return hasFullCoverage(earlier, base, head);
  }
  ready(row: Row): boolean {
    return ready(row, this.options);
  }
  /** Whether the policy or a receipt, unless none was read, asks who reviewed: that needs Python. */
  scoped(...heads: unknown[]): boolean {
    return this.from.pol.lp.required || heads.some((head) => this.scopes?.has(head) !== false);
  }
  /** `qualifies` for a review that needs no receipt while its range has no recorded author. */
  private qualifies(row: Row): boolean {
    if (byAuthor(row)) return false;
    if (this.scoped(row.head)) defer("scoped predecessor qualification");
    return true;
  }
  guardReads(check: () => void): void {
    this.onRead = check;
  }
  cached(range: Range, ...flags: string[]): ReadonlySet<string> | undefined {
    return this.known.get([...flags, keyOf(range)].join(" "));
  }
  commits(range: Range, ...flags: string[]): ReadonlySet<string> {
    const key = [...flags, keyOf(range)].join(" ");
    const known = this.known.get(key);
    if (known) return known;
    this.onRead?.();
    const out = this.from.git(["rev-list", ...flags, keyOf(range)]);
    if (out.code !== 0) return defer("unreadable delta history");
    const commits = new Set(out.text.split("\n").filter(Boolean));
    this.known.set(key, commits);
    return commits;
  }
  /** Heads inside a delta that a review with findings examined. A fix there may count, unless it
   * is `counted` already: that needs Python. */
  private between(delta: Delta, counted: ReadonlySet<number>): string[] {
    const inner = this.commits({ base: delta.from, head: delta.head }, "--ancestry-path");
    const inside = this.rows.filter(([, r]) => r.base === delta.base && inner.has(String(r.head)));
    if (inside.some(([n, row]) => !counted.has(n) && listed(row).length > 0))
      defer("nested delta qualification");
    return inside.flatMap(([, row]) =>
      indexedFinding(row) && row.head !== delta.head ? [String(row.head)] : [],
    );
  }
  /** The ranges a review may stand for: the landing and each delta predecessor. */
  links(): Range[] {
    const deltas = this.rows.flatMap(([, row]) => deltaOf(row) ?? []);
    return [this.target, ...deltas.map(({ base, from }) => ({ base, head: from }))];
  }
  /** The heads a delta at round `n` depends on, and the runs that fixes on the way resolved. */
  chain(n: number, delta: Delta): { heads: Set<string>; resolved: Set<string>; first: number } {
    const heads = new Set([delta.from]);
    const resolved = new Set<string>();
    const history = [delta];
    const counted = new Set([n]);
    let first = n;
    for (const [m, prior] of [...this.rows].reverse()) {
      if (m >= n || prior.base !== delta.base || !heads.has(String(prior.head))) continue;
      first = m;
      counted.add(m);
      const span = deltaOf(prior);
      if (span) {
        heads.add(span.from);
        history.push(span);
      }
      if (listed(prior).length > 0 && this.qualifies(prior))
        for (const run of listed(prior)) resolved.add(run);
    }
    for (const span of history) for (const head of this.between(span, counted)) heads.add(head);
    return { heads, resolved, first };
  }
  /** `_delta_review_requirements`: the runs that a delta at round `n` must resolve. */
  needs(n: number, delta: Delta): string[] {
    const { heads, resolved } = this.chain(n, delta);
    const required = this.rows.flatMap(([, prior]) => {
      if (prior.base !== delta.base || this.ready(prior) || !heads.has(String(prior.head)))
        return [];
      if (!rev.truthy(prior.run_id) || resolved.has(runOf(prior))) return [];
      return [String(prior.run_id)];
    });
    return [...new Set(required)].sort();
  }
}
