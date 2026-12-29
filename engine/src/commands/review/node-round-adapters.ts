// #617 B7a P4c/P10a: thin adapter facade for review-round ports (keeps module dependency counts small).
export { assetsPath } from "../../core/entry.ts";
export { cleanRef } from "../../projection/clean-ref.ts";
export { loadCatalog, type Catalog } from "../../reviewer-selection/entry.ts";
export { repoOf, reviewCheckoutRepo, toplevel } from "../ledger/log-repo.ts";
export { bindStaged } from "./candidate.ts";
export { capTurn, type DecideHooks } from "./cap-decide.ts";
export { recordedRef, type CapHistory, type CapHooks } from "./cap-flow.ts";
export { hasFullCoverage } from "./coverage.ts";
export { isHygieneDelta } from "./hygiene-delta.ts";
export { LedgerAccessError, MalformedRowError, reviewEntries } from "./ledger-read.ts";
export { linkedResolutions, linkedRows, type Recorded } from "./linked-findings.ts";
export { historical, roundEvidence, type Positioned } from "./moved.ts";
export { correctionEnabled, refRounds, reviewOutcome, type ReviewOptions } from "./outcome.ts";
export { isMap, truthy, type Row } from "./projection.ts";
export type { RecordInput, TailHooks } from "./record-review.ts";
export { isCommitSha, reviewCommit, reviewGit, uniqueMergeBase, type Git } from "./refs.ts";
export { closeForRedesign, closingRow } from "./redesign-close.ts";
export { finishRecording } from "./report-round.ts";
export { checkResolutions, runKey, sameRun, type Retry } from "./resolutions.ts";
export { inheritedRef } from "./review-append.ts";
export { catalogFile } from "./review-identity.ts";
export { capRefKey } from "./review-rows.ts";
export type { CapTurn, RoundPorts } from "./review-round.ts";
export { checkoutRange } from "./reviewed-range.ts";
export { reviewFixCommand } from "./round-commands.ts";
export { roundLineage } from "./round-lineage.ts";
export { reviewOptions } from "./round-options.ts";
export { compatibility, projectOptions, selectedPolicy } from "./round-policy.ts";
export { reviewCheckoutRef } from "./round-ref.ts";
export { reviewRow } from "./row-types.ts";
export { pyEquals } from "./values.ts";
export {
  declaredNames,
  disjointFrom,
  type History,
  isolatedProject,
  sameRefProjects,
} from "./foreign-rows.ts";
