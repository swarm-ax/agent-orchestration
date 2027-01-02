// #617 B7a P4c/P10a: thin adapter facade for review-round ports (keeps module dependency counts small).
export { shellQuote } from "../../commands-dispatch/pycompat.ts";
export { assetsPath } from "../../core/entry.ts";
export { reconcileAdjudicatedVerdict } from "../../review-budget/verdict-reconcile.ts";
export { attach, readAdjudicationRows } from "./review-adjudicate.ts";
export { cleanRef } from "../../projection/clean-ref.ts";
export {
  loadTextCatalog,
  requireTextAssets,
  type Catalog,
} from "../../reviewer-selection/entry.ts";
export { CAP_FIELDS } from "../landing/cap-reservations.ts";
export { PyValueError } from "../landing/forge/errors.ts";
export { instant } from "../ledger/gate-rows.ts";
export { repoOf, reviewCheckoutRepo, toplevel } from "../ledger/log-repo.ts";
export { bindStaged } from "./candidate.ts";
export { capTurn, type CorrectionCycle, type DecideHooks } from "./cap-decide.ts";
export {
  CORRECTION_DISABLED,
  recordedRef,
  type CapHistory,
  type CapHooks,
  type Cycle,
} from "./cap-flow.ts";
export { hasFullCoverage } from "./coverage.ts";
export { evidenceStore } from "./evidence-store.ts";
export { isHygieneDelta } from "./hygiene-delta.ts";
export { entryRole, parsePme } from "./ledger-fields.ts";
export { LedgerAccessError, MalformedRowError, reviewEntries } from "./ledger-read.ts";
export { linkedResolutions, linkedRows, type Recorded } from "./linked-findings.ts";
export { mergeRequest } from "./merge-chain.ts";
export { preservesPatch } from "./merge-evidence.ts";
export { rangeDiscovery } from "./range-discovery.ts";
export { hasRangeDiff, implementationReceipts, scopeReceiptOpts } from "./merge-patch.ts";
export { historical, roundEvidence, type Positioned } from "./moved.ts";
export {
  correctionEnabled,
  numberedRounds,
  refRounds,
  reviewOutcome,
  type ReviewOptions,
} from "./outcome.ts";
export { isMap, truthy, type Row } from "./projection.ts";
export type { RecordInput, TailHooks } from "./record-review.ts";
export { isCommitSha, reviewCommit, reviewGit, uniqueMergeBase, type Git } from "./refs.ts";
export { closeForRedesign, closingRow } from "./redesign-close.ts";
export { capRebaseReceipt, pendingCorrection } from "./report-cap.ts";
export { finishRecording } from "./report-round.ts";
export { Defer, isAscii } from "./report-text.ts";
export { checkResolutions, runKey, sameRun, type Retry } from "./resolutions.ts";
export { inheritedRef } from "./review-append.ts";
export { catalogFile } from "./review-identity.ts";
export { freshContextEligible } from "./review-models.ts";
export { SkillVersionHold, type CapTurn, type RoundPorts } from "./review-round.ts";
export { capRefKey } from "./review-rows.ts";
export { checkoutRange } from "./reviewed-range.ts";
export { reviewFixCommand } from "./round-commands.ts";
export type { RoundAssets, RoundTarget } from "./round-inputs.ts";
export { roundLineage } from "./round-lineage.ts";
export { explicitCrossFamily, sameFamilyAllowed } from "./cap-update.ts";
export { reviewOptions } from "./round-options.ts";
export { projectOptions, selectedPolicy } from "./round-policy.ts";
export { reviewCheckoutRef } from "./round-ref.ts";
export { reviewRow } from "./row-types.ts";
export { lookup, validBinding } from "./selection-receipt.ts";
export { pyEquals } from "./values.ts";
export { declaredNames, disjointFrom, isolatedProject, sharedCommit } from "./foreign-rows.ts";
export { readReviewLines, type PrepareReview } from "./record-snapshot.ts";
