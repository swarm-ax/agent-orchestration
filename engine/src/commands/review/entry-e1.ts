// Slice E1 public entrypoint: fail-closed tail-guard + read journal + governance-summary archive cache (Part of #617 / #618).
export * from "./tail-guard.ts";
export * from "./read-journal.ts";
export {
  GOVERNANCE_DROPPED_EVENTS,
  loadGovernanceArchive,
  loadGovernanceArchives,
  persistGovernanceSummaries,
  type GovernanceArchiveBatch,
  type GovernanceArchiveEntry,
  type GovernanceArchiveSummary,
  type LoadedGovernanceArchive,
} from "../../host/ledger-cache.ts";
