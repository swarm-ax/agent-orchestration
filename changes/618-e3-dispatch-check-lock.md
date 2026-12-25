---
bump: patch
---
- Move heavy ledger reads in TypeScript `dispatch-check` outside `reviews.lock.sqlite` onto a single pre-lock governance view (`loadGovernanceArchives` + live active file with physical `seen = { pos: batch.lineCount }`) and verify concurrent appends under the lock via `captureLedgerRevision` + `unaffectedTail` + `createInvalidates` with up to 3 optimistic retries outside the lock plus 1 serialized fallback (Part of #618 / #617).
- Defer `review.repo_transfers` before reading the ledger and persist governance archive summaries only outside locks after committing to a handled verdict, never before a possible defer.
