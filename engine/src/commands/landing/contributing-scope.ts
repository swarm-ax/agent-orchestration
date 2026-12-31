// Conflicting scope receipts on a range that contributes to a landing: the ranges Python's
// `_merge_fix_coverage` and contained-fix qualifier ask `author_for` about (orch_review_ranges).
import * as sel from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { qualifyingReview, receiptModel } from "../review/qualifying.ts";
import { defer } from "./complex-ref.ts";
import { LandingError } from "./entry.ts";
import type { RC } from "./node-review-context.ts";
import type { Replay } from "./range-plan.ts";
import { preserves } from "./replay-probe.ts";

const CONFLICT = "reconcile conflicting scope author receipts for the current range";

export type ScopeContext = {
  readonly authorFor: (base: string, head: string) => rev.Row | null;
  readonly catalog: () => unknown;
  readonly impl: ReadonlySet<string>;
};
type Span = { readonly base: string; readonly head: string };
/** `sure` ranges are ones Python certainly reads; the others only may be read. */
type Reach = "sure" | "maybe" | undefined;
type Relevant = Span & { readonly cutoff: number; readonly sure: boolean };
type Numbered = Span & { readonly n: number; readonly row: rev.Row };

const NOT_CLEAN = new Set<unknown>(["findings", "regression", "design-gap"]);

/** The rows a qualifier reads a receipt for: clean-tree reviews by someone other than the author. */
function readable(rows: readonly rev.Row[], impl: ReadonlySet<string>): Numbered[] {
  return rows.flatMap((row, i) => {
    const { base, head } = row;
    if (typeof base !== "string" || typeof head !== "string") return [];
    if (row.dirty !== false || rev.truthy(row._implementer_run) || row.role === "implementer")
      return [];
    if (Object.hasOwn(row, "unexecuted") || impl.has(String(row.run_id))) return [];
    return [{ n: i + 1, base, head, row }];
  });
}

function conflicting(ctx: ScopeContext, base: string, head: string): boolean {
  try {
    ctx.authorFor(base, head);
    return false;
  } catch (err) {
    if (err instanceof LandingError) return true;
    throw err;
  }
}

/** Python's qualifier for a delta link, without the same-family allowance: a yes is certain. */
function qualified(rc: RC, ctx: ScopeContext, x: Numbered): boolean {
  if (conflicting(ctx, x.base, x.head)) return false;
  const author = ctx.authorFor(x.base, x.head) ?? {};
  if (!rc.pol.lp.required && Object.keys(author).length === 0) return true;
  if (x.row.role !== "reviewer") return false;
  if (author.role !== "implementer" && author.role !== "orchestrator") return false;
  const catalog = ctx.catalog() as sel.Catalog;
  const family = sel.family(receiptModel(catalog, author));
  if (family === undefined) return false;
  const options = { verifiedTransitions: true, verifiedFixes: new Set([x.row]) };
  return qualifyingReview([x.row], [x.row], catalog, author, family, options) !== undefined;
}

function reach(rc: RC, relevant: readonly Relevant[], x: Numbered, replay?: Replay): Reach {
  let found: Reach;
  // Fresh ranges: a compiled build copies a wider record into a narrower one.
  const old = { base: x.base, head: x.head };
  for (const r of relevant) {
    if (x.n >= r.cutoff) continue;
    let link: Reach;
    if (r.base === x.base && r.head === x.head) link = "sure";
    else {
      const next = { base: r.base, head: r.head };
      if (preserves(rc.git, old, next, true, false, replay)) link = "sure";
      else if (preserves(rc.git, old, next, true, true, replay)) link = "maybe";
    }
    if (link === "sure" && r.sure) return "sure";
    if (link !== undefined) found = "maybe";
  }
  return found;
}

/** `_after_final_review`: the position of the target's last final review. Earlier matches drop. */
function finalCut(rows: Numbered[], target: Span): number {
  const last = rows.findLast(
    (x) =>
      x.row.cap_decision === "land" &&
      x.base === target.base &&
      x.head === target.head &&
      rev.identifiedReviewRun(x.row),
  );
  return last?.n ?? 0;
}

/** The ranges the target's delta chain depends on, each with the last row position that counts. */
function contributing(
  rc: RC,
  ctx: ScopeContext,
  rows: Numbered[],
  target: Span,
  replay?: Replay,
): Relevant[] {
  const deltas = rows.filter((x) => rev.truthy(x.row.delta_from));
  const relevant: Relevant[] = [];
  // Only reviews that survive the cut start the walk; earlier history still serves them.
  const cut = finalCut(rows, target);
  for (const x of deltas.filter((d) => d.n >= cut)) {
    const sure = x.base === target.base && x.head === target.head;
    if (sure || preserves(rc.git, { base: x.base, head: x.head }, target, true, true, replay))
      relevant.push({ base: x.base, head: x.head, cutoff: x.n + 1, sure });
  }
  for (const x of [...deltas].reverse()) {
    const link = reach(rc, relevant, x, replay);
    if (link === undefined) continue;
    const sure = link === "sure" && qualified(rc, ctx, x);
    relevant.push({ base: x.base, head: String(x.row.delta_from), cutoff: x.n, sure });
  }
  return relevant;
}

/** Python holds on a conflicting receipt for any range it reads, not only the landing range. */
export function contributingScope(
  rc: RC,
  ctx: ScopeContext,
  rows: readonly rev.Row[],
  target: Span,
  replay?: Replay,
): void {
  const findings = rows.some((r) => NOT_CLEAN.has(r.result));
  if (!findings && !rows.some((r) => rev.truthy(r.delta_from))) return;
  const all = readable(rows, ctx.impl);
  const bad = all.filter((x) => conflicting(ctx, x.base, x.head));
  if (bad.length === 0) return;
  const relevant = contributing(rc, ctx, all, target, replay);
  const reached = bad.map((x) => reach(rc, relevant, x, replay));
  if (reached.includes("sure")) throw new LandingError(CONFLICT);
  // With findings, Python also reads full reviews and resolutions outside the delta chain.
  const contained = (x: Numbered) => !rev.truthy(x.row.delta_from) || x.row.resolves !== undefined;
  if (reached.includes("maybe") || (findings && bad.some(contained)))
    defer("conflicting scope on a contributing range");
}
