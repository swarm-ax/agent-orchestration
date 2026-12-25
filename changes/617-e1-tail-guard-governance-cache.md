---
bump: patch
---
- Add pure fail-closed ledger tail verification module `engine/src/commands/review/tail-guard.ts` (`unaffectedTail`, `createInvalidates`, `isRelevantRow`, `captureLedgerRevision`) exposed via `entry-e1.ts` (Part of #617).
- Add the `governance-summary` archive cache profile in `engine/src/host/ledger-cache.ts` (`GOVERNANCE_DROPPED_EVENTS`, `loadGovernanceArchive`, `loadGovernanceArchives`, `persistGovernanceSummaries`) dropping only `usage`/`gate`/`quota-sample` and preserving physical `pos`/`lineCount` and exact `malformedLine` locations without altering existing `select` or `tick` profiles.
