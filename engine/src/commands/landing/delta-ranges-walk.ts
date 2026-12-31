// `_DeltaEvidence` (orch_review_deltas.py) over clean rows without range-diff scope: all verified.
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { listed, ready } from "./delta-ranges-evidence.ts";
import { keyOf, RangeFacts, type Range, type Source } from "./delta-ranges-match.ts";

const { hasFullCoverage } = rev;
type Row = rev.Row;
export type Pair = readonly [number, Row];
export type Delta = { base: string; from: string; head: string };

const NON_CLEAN = new Set<unknown>(rev.REVIEW_RESULTS.slice(1));
export const found = (row: Row): boolean => NON_CLEAN.has(row.result);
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
  readonly facts: RangeFacts;
  private readonly known = new Map<string, ReadonlySet<string>>();
  readonly target: Range;
  private readonly scopes: ReadonlySet<unknown> | undefined;

  constructor(from: Source, rows: readonly Row[], target: Range, guess?: boolean) {
    this.target = target;
    const authors = from.entries?.filter(([, r]) => r.get("event") === "implementation");
    if (authors) this.scopes = new Set<unknown>(authors.map(([, r]): unknown => r.get("head")));
    this.all = rows;
    this.crossed = rows.some((row) => row.base !== target.base);
    this.rows = rows.map((row, i): Pair => [i + 1, row]);
    this.options = from.pol.lp.options as unknown as rev.ReviewOptions;
    this.paths = (from.pol.lp.options as { text_only_paths?: string[] }).text_only_paths ?? [];
    this.from = from;
    this.facts = new RangeFacts(from, this.paths, guess);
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
  qualifies(row: Row, enclosing?: Range): boolean {
    if (byAuthor(row)) return false;
    if (this.scoped(row.head, enclosing?.head))
      defer(enclosing ? "scoped contained finding" : "scoped predecessor qualification");
    return true;
  }
  commits(range: Range, ...flags: string[]): ReadonlySet<string> {
    const key = [...flags, keyOf(range)].join(" ");
    const known = this.known.get(key);
    if (known) return known;
    const out = this.from.git(["rev-list", ...flags, keyOf(range)]);
    if (out.code !== 0) return defer("unreadable delta history");
    const commits = new Set(out.text.split("\n").filter(Boolean));
    this.known.set(key, commits);
    return commits;
  }
  private path({ from, head }: Delta): ReadonlySet<string> {
    return this.commits({ base: from, head }, "--ancestry-path");
  }
  /** `_commits_preserved`: only automatic merges follow `from`. */
  kept(from: string, to: string): boolean {
    if (from === to) return true;
    const range = { base: from, head: to };
    const merges = this.commits(range, "--ancestry-path", "--parents", "--min-parents=2");
    const clean = (line: string) => {
      const [sha = "", ...parents] = line.split(" ");
      return parents.length === 2 && this.facts.automatic(sha);
    };
    return this.path({ base: "", from, head: to }).size > 0 && Array.from(merges).every(clean);
  }
  /** Heads inside a delta that a review with findings examined before round `before`. */
  between(delta: Delta, before = Infinity): string[] {
    return this.rows.flatMap(([n, row]) => {
      const head = String(row.head);
      const outer = row.base !== delta.base || head === delta.from || head === delta.head;
      return outer || n >= before || !found(row) || !this.path(delta).has(head) ? [] : [head];
    });
  }
  /** `_contained_resolutions`: a fix inside the span that is not `counted` already clears nothing
   * without a qualified author. */
  private checkNested(span: Delta, counted: ReadonlySet<number>): void {
    const commits = this.path(span);
    for (const [n, fix] of this.rows) {
      const [own, last] = [rangeOf(fix), String(fix.head)];
      if (counted.has(n) || own.base !== span.base || !deltaOf(fix) || !commits.has(last)) continue;
      const inside = listed(fix).some((run) => {
        const target = this.rows.findLast(([m, r]) => m < n && r.run_id === run)?.[1];
        return (
          target !== undefined && target.head !== span.head && commits.has(String(target.head))
        );
      });
      if (!inside || !this.kept(last, span.head)) continue;
      if (this.scoped(last) || this.links().some((link) => this.facts.matches(own, link)))
        defer("nested delta qualification");
    }
  }
  /** The ranges a review may stand for: the landing and each delta predecessor. */
  links(): Range[] {
    const deltas = this.rows.flatMap(([, row]) => deltaOf(row) ?? []);
    return [this.target, ...deltas.map(({ base, from }) => ({ base, head: from }))];
  }
  /** The heads a delta at round `n` depends on, and the runs that fixes on the way resolved. */
  private chain(
    n: number,
    delta: Delta,
    before?: number,
  ): { heads: Set<string>; resolved: Set<string> } {
    const heads = new Set([delta.from]);
    const resolved = new Set<string>();
    const history = [delta];
    const counted = new Set([n]);
    for (const [m, prior] of [...this.rows].reverse()) {
      if (m >= n || prior.base !== delta.base || !heads.has(String(prior.head))) continue;
      counted.add(m);
      const span = deltaOf(prior);
      if (span) {
        heads.add(span.from);
        history.push(span);
      }
      if (listed(prior).length > 0 && this.qualifies(prior))
        for (const run of listed(prior)) resolved.add(run);
    }
    for (const span of history) {
      for (const head of this.between(span, before)) heads.add(head);
      this.checkNested(span, counted);
    }
    return { heads, resolved };
  }
  /** `_delta_review_requirements`: the runs that a delta at round `n` must resolve. */
  needs(n: number, delta: Delta, historical = false): string[] {
    const { heads, resolved } = this.chain(n, delta, historical ? n : undefined);
    const required = this.rows.flatMap(([m, prior]) => {
      if (historical && m >= n) return [];
      if (prior.base !== delta.base || this.ready(prior) || !heads.has(String(prior.head)))
        return [];
      if (!rev.truthy(prior.run_id) || resolved.has(runOf(prior))) return [];
      return [String(prior.run_id)];
    });
    return [...new Set(required)].sort();
  }
}
