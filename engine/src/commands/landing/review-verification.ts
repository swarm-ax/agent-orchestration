// B7a P6a: `pending_verification` (`orch_review_verification.py`) with rule #1769.
// A clean cross-family full review without UNEXECUTED whose examined range equals the landing
// range clears earlier verification gaps; a short `--base` SHA never matches.
import type { ReviewOptions } from "../review/outcome.ts";
import { truthy, type Row } from "../review/projection.ts";
import { isCommitSha } from "../review/refs.ts";
import { resolutionSourceReady, reviewRowShape, runKey } from "../review/resolutions.ts";
import { LandingError } from "./stop.ts";

export interface PendingVerificationInput {
  readonly landingRange: readonly [base: string | null, head: string];
  readonly rows: readonly Row[];
  readonly accepted: readonly (readonly [number, Row])[];
  readonly options: ReviewOptions;
  readonly rebaseErrors: ReadonlyMap<number, string>;
  readonly qualifies: (review: Row, prefix: readonly Row[]) => boolean;
  readonly authorFor: (base: string, head: string) => Row | null;
  readonly coversGap: (examined: readonly [string, string], gap: Row) => boolean;
}
interface State {
  readonly accepted: ReadonlyMap<number, Row>;
  readonly pending: Map<string, Row>;
  readonly missing: Map<string, readonly [string, string]>;
  readonly fullBase: string | null;
}

const hasRangeDiff = (row: Row): boolean =>
  ["scope", "old_base", "old_head"].some((key) => Object.hasOwn(row, key));

function resolvedKeys(
  input: PendingVerificationInput,
  review: Row,
  examined: readonly [string, string],
  accepted: boolean,
  st: State,
): string[] {
  const cleanFull =
    review.result === "clean" && !truthy(review.delta_from) && !hasRangeDiff(review);
  const landHead = input.landingRange[1];
  const fullOnLineage =
    cleanFull &&
    (accepted || (st.fullBase !== null && input.coversGap([st.fullBase, landHead], review)));
  const landingMatch =
    st.fullBase !== null && examined[0] === st.fullBase && examined[1] === landHead;
  const explicit = new Set(Array.isArray(review.resolves) ? review.resolves.map(runKey) : []);
  const resolved: string[] = [];
  for (const turnKey of st.pending.keys()) {
    const gap = st.pending.get(turnKey);
    if (!gap) continue;
    const same = examined[0] === gap.base && examined[1] === gap.head;
    if (
      (explicit.has(turnKey) && (same || accepted)) ||
      (cleanFull && (same || landingMatch || (fullOnLineage && input.coversGap(examined, gap))))
    )
      resolved.push(turnKey);
  }
  return resolved;
}

function recordGap(row: Row, pending: Map<string, Row>): void {
  const turnKey = runKey(row.run_id);
  if (turnKey === undefined || !reviewRowShape(row))
    throw new LandingError("repair the malformed required verification in the review ledger");
  pending.set(turnKey, row);
}

function applyRow(input: PendingVerificationInput, n: number, row: Row, st: State): void {
  if (Object.hasOwn(row, "unexecuted")) return recordGap(row, st.pending);
  if (st.pending.size === 0 || input.rebaseErrors.has(n) || truthy(row._implementer_run)) return;
  const review = st.accepted.get(n) ?? row;
  if (!resolutionSourceReady(review, n, input.options)) return;
  const examined: readonly [string, string] = [review.base as string, review.head as string];
  const resolved = resolvedKeys(input, review, examined, st.accepted.has(n), st);
  if (resolved.length === 0) return;
  if (input.qualifies(review, input.rows.slice(0, n))) {
    for (const turnKey of resolved) st.pending.delete(turnKey);
  } else if (
    review.relation !== "same-family" &&
    !truthy(input.authorFor(examined[0], examined[1]))
  )
    for (const turnKey of resolved) st.missing.set(turnKey, examined);
}

/** `pending_verification` with rule #1769; a short `--base` SHA never matches. */
export function pendingVerification(input: PendingVerificationInput): {
  readonly pending: readonly Row[];
  readonly missingScope: readonly [string, string] | null;
} {
  const [landBase, landHead] = input.landingRange;
  const fullBase =
    landBase !== null && isCommitSha(landBase) && isCommitSha(landHead) ? landBase : null;
  const st: State = {
    accepted: new Map<number, Row>(input.accepted),
    pending: new Map(),
    missing: new Map(),
    fullBase,
  };
  for (const [index, row] of input.rows.entries()) applyRow(input, index + 1, row, st);
  const firstKey = Array.from(st.pending.keys()).find((key) => st.missing.has(key));
  return {
    pending: Array.from(st.pending.values()),
    missingScope: firstKey === undefined ? null : (st.missing.get(firstKey) ?? null),
  };
}
