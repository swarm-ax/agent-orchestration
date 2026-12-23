---
bump: patch
---

- Answer `ledger-check`, with only `--now` and `--full`, in the engine for a single-file ledger and its numbered archives (`Closes #1695`). A short Node child checks that the writers' lock is intact and free, so no Python is needed and the audit never frees the lock of a writer in its own process. A damaged or held lock, repair, migration, repository filters, split layouts, rollups, thread snapshots and selection receipts still run Python, and so does the native binary when the ledger can rotate.
