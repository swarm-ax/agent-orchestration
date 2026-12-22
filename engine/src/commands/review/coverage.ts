// _has_full_coverage (orch_review_deltas.py): whether clean-tree reviews in ledger order cover a range.
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { asPython, hashKey, pyEquals } from "./values.ts";

export interface CoverageOptions {
  /** Row indexes whose range-diff evidence is invalid (Python `n in errors`). */
  readonly errors?: readonly unknown[];
  /** A verified range-diff or merge resolution extends any covered range. */
  readonly verifiedRangeDiffs?: boolean;
}

/** A Python `(base, head)` tuple slot: `True`, `1` and `1.0` share one; a container is unhashable. */
const slot = (base: unknown, head: unknown) => JSON.stringify([hashKey(base), hashKey(head)]);
const RANGE_KEYS = ["scope", "old_base", "old_head"];

/**
 * `_has_full_coverage`: one pass in ledger order. A full clean-tree review covers its range; a delta
 * covers it when its `base..delta_from` is covered; a range-diff when its old range is covered (or, when
 * verified, any range is).
 */
function coverage(
  rows: readonly (readonly [unknown, Row])[],
  base: unknown,
  head: unknown,
  options: CoverageOptions = {},
): boolean {
  const skipped = new Set((options.errors ?? []).map(hashKey));
  const covered = new Set<string>();
  for (const [index, row] of rows) {
    if (
      skipped.has(hashKey(index)) ||
      row.dirty !== false ||
      truthy(row._implementer_run) ||
      row.role === "implementer"
    )
      continue;
    const [start, end] = [row.base, row.head];
    if (!truthy(start) || !truthy(end) || pyEquals(start, end)) continue;
    let reached: boolean;
    if (RANGE_KEYS.some((key) => Object.hasOwn(row, key)))
      reached =
        covered.has(slot(row.old_base, row.old_head)) ||
        (options.verifiedRangeDiffs === true &&
          covered.size > 0 &&
          (row.scope === "range-diff" || row.scope === "merge-resolution"));
    else if (truthy(row.delta_from)) reached = covered.has(slot(start, row.delta_from));
    else reached = true;
    if (reached) covered.add(slot(start, end));
  }
  return covered.has(slot(base, head));
}
export const hasFullCoverage = asPython(coverage, (rows, base, head, options?: CoverageOptions) => [
  [base, head, options?.errors],
  rows.map(([index]) => index),
  rows.map(([, row]) => row),
]);
