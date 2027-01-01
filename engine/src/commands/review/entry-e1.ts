// Slice E1 public entrypoint: fail-closed tail-guard + governance-summary archive cache (Part of #617).
export * from "./tail-guard.ts";
export * from "./ledger-scan.ts";
export * from "./read-journal.ts";
export { trackingRef } from "./tracking-ref.ts";
export { watchPlainGit, type PlainGitOptions } from "./git-watch.ts";
export {
  GOVERNANCE_DROPPED_EVENTS,
  loadGovernanceArchive,
  loadGovernanceArchives,
  persistGovernanceSummaries,
  withArchiveMemo,
  type GovernanceArchiveBatch,
  type GovernanceArchiveEntry,
  type GovernanceArchiveSummary,
  type LoadedGovernanceArchive,
} from "../../host/ledger-cache.ts";
