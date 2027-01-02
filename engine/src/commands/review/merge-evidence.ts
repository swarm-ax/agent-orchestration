// `merge-resolution` evidence validation for `review-round --merge-from`:
// ports the `merge=True` path of `validate_review_evidence` (`orch_review_receipts.py`) and
// `_check_range_diff`, `_range_diff_prerequisites`, `_checked_range_diffs` (`orch_review_ranges.py`).
import type { Catalog } from "../../reviewer-selection/entry.ts";
import * as mc from "./merge-chain.ts";
import * as mp from "./merge-patch.ts";
import * as mh from "./mixed-history.ts";
import { checkEarlierRangeDiffRow, type RangeEvidenceContext } from "./range-evidence.ts";
import type { Retry } from "./resolutions.ts";

export { preservesPatch, reviewEntries, reviewOutcome, type ReviewOptions } from "./merge-patch.ts";

export interface MergeEvidenceContext extends mh.MergeBase {
  readonly path: string;
  readonly aliases: mp.Aliases;
  readonly implementerRuns: ReadonlySet<string>;
  readonly orchestratorRuns: () => ReadonlySet<string>;
  readonly requested?: readonly [unknown, unknown] | undefined;
  readonly catalog: () => Catalog;
  readonly shadowMatch?: ((row: mc.Row, admitted: boolean, reader: string) => boolean) | undefined;
  readonly legacy?: boolean | undefined;
}

/** Validates `scope: "merge-resolution"` evidence matching `validate_review_evidence` in Python. */
export function validateMergeEvidence(
  effective: mc.Row,
  n: number,
  rows: readonly mc.Row[],
  explicit: readonly string[],
  options: mp.ReviewOptions,
  retry: Retry,
  ctx: MergeEvidenceContext,
): string | undefined {
  const [repo, ref] = [String(effective.repo), String(effective.ref)];
  const authorFor = mp.implementationReceipts(ctx.path, repo, ref, ctx.aliases, {
    shadowMatch: ctx.shadowMatch,
    legacy: ctx.legacy,
  });
  const authorRuns = new Set<string>([...ctx.implementerRuns, ...ctx.orchestratorRuns()]);
  let loaded: Catalog;
  try {
    loaded = ctx.catalog();
  } catch (err) {
    if (err instanceof mh.Defer) throw err;
    return "pass a readable --catalog for range-diff evidence";
  }
  const catalog = () => loaded;
  const deps: mh.MergeCheckDeps = { ...ctx, options, catalog, authorFor, authorRuns };
  const rangeCtx: RangeEvidenceContext = {
    ...ctx,
    commandArgs: ctx.a,
    catalog,
    authorFor,
    rangeAuthorRuns: authorRuns,
    textOnlyPaths: (options as unknown as mc.Row).text_only_paths,
  };
  const checked = mh.resolveEarlierRowsWithDelta(rows.slice(0, n - 1), deps, ctx.implementerRuns);
  const { verified } = mh.checkedRangeDiffs(checked, deps, (row, prior) =>
    checkEarlierRangeDiffRow(rangeCtx, row, prior, options),
  );
  if (explicit.length > 0 && !mp.isSet(effective.delta_from))
    return `review ${String(effective.run_id)} covers only the range-diff; record a full review with ${retry(effective, explicit)}`;
  const impl = Object.hasOwn(effective, "implementer") ? String(effective.implementer) : "MODEL";
  try {
    return mh.checkMergeRow(effective, verified, deps, mh.mergeRetryCmd(deps, effective, impl));
  } catch (err) {
    if (err instanceof mc.MergeChainVerificationError && ctx.requested !== undefined) {
      const req: mc.CommitRange = [String(ctx.requested[0]), String(ctx.requested[1])];
      throw mc.fullMergeReviewError(ctx.a, ctx.repoDir, repo, ref, req, err.diagnostic);
    }
    throw err;
  }
}
