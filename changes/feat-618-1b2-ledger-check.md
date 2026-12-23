---
bump: patch
---

- Answer `ledger-check`, with only `--now` and `--full`, in the engine for a single-file ledger and its numbered archives (`Closes #1684`). A short Python child inspects the writers' lock, so the audit never frees the lock of a writer in its own process, and a damaged lock still runs Python. Repair, migration, repository filters, split layouts, rollups, thread snapshots and selection receipts also still run Python.
