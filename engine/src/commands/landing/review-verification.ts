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

const hasRangeDiff = (row: Row): boolean =>
  ["scope", "old_base", "old_head"].some((key) => Object.hasOwn(row, key));

function resolvedKeys(
  pending: ReadonlyMap<string, Row>,
  review: Row,
  examined: readonly [string, string],
  accepted: boolean,
  fullBase: string | null,
  landHead: string,
  coversGap: (examined: readonly [string, string], gap: Row) => boolean,
): string[] {
  const cleanFull =
    review.result === "clean" && !truthy(review.delta_from) && !hasRangeDiff(review);
  const fullOnLineage =
    cleanFull && (accepted || (fullBase !== null && coversGap([fullBase, landHead], review)));
  const landingMatch = fullBase !== null && examined[0] === fullBase && examined[1] === landHead;
  const explicit = new Set(Array.isArray(review.resolves) ? review.resolves.map(runKey) : []);
  const resolved: string[] = [];
  for (const [turnKey, gap] of pending) {
    const same = examined[0] === gap.base && examined[1] === gap.head;
    if (
      (explicit.has(turnKey) && (same || accepted)) ||
      (cleanFull && (same || landingMatch || (fullOnLineage && coversGap(examined, gap))))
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

function applyRow(
  input: PendingVerificationInput,
  n: number,
  row: Row,
  acceptedRows: ReadonlyMap<number, Row>,
  pending: Map<string, Row>,
  missingScope: Map<string, readonly [string, string]>,
  fullBase: string | null,
): void {
  if (Object.hasOwn(row, "unexecuted")) return recordGap(row, pending);
  if (pending.size === 0 || input.rebaseErrors.has(n) || truthy(row._implementer_run)) return;
  const review = acceptedRows.get(n) ?? row;
  if (!resolutionSourceReady(review, n, input.options)) return;
  const examined: readonly [string, string] = [review.base as string, review.head as string];
  const resolved = resolvedKeys(
    pending,
    review,
    examined,
    acceptedRows.has(n),
    fullBase,
    input.landingRange[1],
    input.coversGap,
  );
  if (resolved.length === 0) return;
  if (input.qualifies(review, input.rows.slice(0, n))) {
    for (const turnKey of resolved) pending.delete(turnKey);
  } else if (
    review.relation !== "same-family" &&
    !truthy(input.authorFor(examined[0], examined[1]))
  )
    for (const turnKey of resolved) missingScope.set(turnKey, examined);
}

/** `pending_verification` with rule #1769; a short `--base` SHA never matches. */
export function pendingVerification(input: PendingVerificationInput): {
  readonly pending: readonly Row[];
  readonly missingScope: readonly [string, string] | null;
} {
  const acceptedRows = new Map<number, Row>(input.accepted);
  const pending = new Map<string, Row>();
  const missingScope = new Map<string, readonly [string, string]>();
  const [landBase, landHead] = input.landingRange;
  const fullBase =
    landBase !== null && isCommitSha(landBase) && isCommitSha(landHead) ? landBase : null;
  for (const [index, row] of input.rows.entries())
    applyRow(input, index + 1, row, acceptedRows, pending, missingScope, fullBase);
  const firstKey = Array.from(pending.keys()).find((key) => missingScope.has(key));
  return {
    pending: Array.from(pending.values()),
    missingScope: firstKey === undefined ? null : (missingScope.get(firstKey) ?? null),
  };
}
