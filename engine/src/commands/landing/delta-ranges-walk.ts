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
/** Rows by `key`, in ledger order. A row without one is left out. */
function group(pairs: readonly Pair[], key: (row: Row) => string | undefined) {
  const groups = new Map<string, Pair[]>();
  for (const pair of pairs) {
    const at = key(pair[1]);
    const known = at === undefined ? undefined : groups.get(at);
    if (known) known.push(pair);
    else if (at !== undefined) groups.set(at, [pair]);
  }
  return groups;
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
  // One index per question and one entry per delta round keep a long history from being rescanned.
  private readonly ranges: ReadonlyMap<string, readonly Pair[]>;
  private readonly runs: ReadonlyMap<string, readonly Pair[]>;
  private readonly found: ReadonlyMap<string, readonly Pair[]>;
  private readonly fixes: ReadonlyMap<string, readonly Pair[]>;
  private readonly open: ReadonlyMap<string, readonly Pair[]>;
  private readonly inner = new Map<number, readonly Pair[]>();
  private readonly nested = new Map<number, readonly Pair[]>();
  private linked: Range[] | undefined;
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
    this.facts = new RangeFacts(from, this.paths);
    const base = (row: Row) => String(row.base);
    this.ranges = group(this.rows, (row) => keyOf(rangeOf(row)));
    this.runs = group(this.rows, (row) => rev.runKey(row.run_id));
    this.found = group(this.rows, (row) => (found(row) ? base(row) : undefined));
    this.fixes = group(this.rows, (row) =>
      deltaOf(row) && listed(row).length > 0 ? base(row) : undefined,
    );
    this.open = group(this.rows, (row) => (this.ready(row) ? undefined : base(row)));
  }
  covers(base: string, head: string, n = Infinity): boolean {
    const earlier = this.rows.filter(([m]) => m < n).map(([m, row]): [unknown, Row] => [m, row]);
    return hasFullCoverage(earlier, base, head);
  }
  ready(row: Row): boolean {
    return ready(row, this.options);
  }
  /** The reviews of a range before round `n`. */
  earlier(n: number, range: Range): Pair[] {
    return (this.ranges.get(keyOf(range)) ?? []).filter(([m]) => m < n);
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
  /** Heads inside the delta of round `n` that a review with findings examined before `before`. */
  between(n: number, delta: Delta, before = Infinity): string[] {
    const inside = ([, row]: Pair) => {
      const head = String(row.head);
      return head !== delta.from && head !== delta.head && this.path(delta).has(head);
    };
    const inner = this.inner.get(n) ?? (this.found.get(delta.base) ?? []).filter(inside);
    this.inner.set(n, inner);
    return inner.flatMap(([m, row]) => (m < before ? [String(row.head)] : []));
  }
  /** Fixes inside the delta of round `n` that name a finding inside it. */
  private inside(n: number, span: Delta): readonly Pair[] {
    const known = this.nested.get(n);
    if (known) return known;
    const nested = (this.fixes.get(span.base) ?? []).filter(([m, fix]) => {
      const commits = this.path(span);
      if (!commits.has(String(fix.head))) return false;
      return listed(fix).some((run) => {
        const target = this.runs.get(run)?.findLast(([k]) => k < m)?.[1];
        const head = String(target?.head);
        return target !== undefined && head !== span.head && commits.has(head);
      });
    });
    this.nested.set(n, nested);
    return nested;
  }
  /** `_contained_resolutions`: a fix inside the span that is not `counted` already clears nothing
   * without a qualified author. */
  private checkNested(n: number, span: Delta, counted: ReadonlySet<number>): void {
    for (const [m, fix] of this.inside(n, span)) {
      const [own, last] = [rangeOf(fix), String(fix.head)];
      if (counted.has(m) || !this.kept(last, span.head)) continue;
      if (this.scoped(last) || this.links().some((link) => this.facts.matches(own, link)))
        defer("nested delta qualification");
    }
  }
  /** The ranges a review may stand for: the landing and each delta predecessor. */
  links(): Range[] {
    const deltas = () => this.rows.flatMap(([, row]) => deltaOf(row) ?? []);
    this.linked ??= [this.target, ...deltas().map(({ base, from }) => ({ base, head: from }))];
    return this.linked;
  }
  /** The heads a delta at round `n` depends on, and the runs that fixes on the way resolved. */
  private chain(
    n: number,
    delta: Delta,
    before?: number,
  ): { heads: Set<string>; resolved: Set<string> } {
    const heads = new Set([delta.from]);
    const resolved = new Set<string>();
    const history: [number, Delta][] = [[n, delta]];
    const counted = new Set([n]);
    for (let m = Math.min(n - 1, this.all.length); m > 0; m--) {
      const prior = this.all[m - 1] ?? {};
      if (prior.base !== delta.base || !heads.has(String(prior.head))) continue;
      counted.add(m);
      const span = deltaOf(prior);
      if (span) {
        heads.add(span.from);
        history.push([m, span]);
      }
      if (listed(prior).length > 0 && this.qualifies(prior))
        for (const run of listed(prior)) resolved.add(run);
    }
    for (const [m, span] of history) {
      for (const head of this.between(m, span, before)) heads.add(head);
      this.checkNested(m, span, counted);
    }
    return { heads, resolved };
  }
  /** `_delta_review_requirements`: the runs that a delta at round `n` must resolve. */
  needs(n: number, delta: Delta, historical = false): string[] {
    const { heads, resolved } = this.chain(n, delta, historical ? n : undefined);
    const required = (this.open.get(delta.base) ?? []).flatMap(([m, prior]) => {
      if ((historical && m >= n) || !heads.has(String(prior.head))) return [];
      if (!rev.truthy(prior.run_id) || resolved.has(runOf(prior))) return [];
      return [String(prior.run_id)];
    });
    return [...new Set(required)].sort();
  }
}
const MAX_CALLS = 400;
export function bounded(git: rev.Git, predicting: () => boolean): rev.Git {
  let calls = 0;
  const reads = new Map<string, ReturnType<rev.Git>>();
  return (args, input) => {
    const key = JSON.stringify(args);
    const hit = input === undefined ? reads.get(key) : undefined;
    if (hit || !predicting()) return hit ?? git(args, input);
    if (++calls > MAX_CALLS) defer("long delta history");
    const result = git(args, input);
    const negative = result.code === 1 && ["diff", "merge-base", "config"].includes(args[0] ?? "");
    const conflict = args[0] === "merge-file" && result.code > 0 && result.code <= 127;
    if (input === undefined && (result.code === 0 || negative || conflict)) reads.set(key, result);
    return result;
  };
}
