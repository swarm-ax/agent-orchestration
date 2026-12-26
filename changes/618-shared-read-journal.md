---
bump: patch
---
- Add shared fail-closed read journal module `engine/src/commands/review/read-journal.ts` (`createReadJournal`, `hashLedgerPrefix`, `DEFAULT_JOURNAL_MAX_FILE_BYTES`) re-exported via `engine/src/commands/review/entry-e1.ts` so lock-minimized commands record consumed file bytes with `lstat` identity (distinguishing absent vs dangling symlinks), directory listings, git queries, and verified active ledger prefixes before the reviews lock and revalidate them once under the lock (Part of #618).
