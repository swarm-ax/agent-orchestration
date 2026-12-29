---
bump: patch
---

- Native `select` verifies the ledger once before committing and caches archive summaries across selection roles. Large ledgers can accept unrelated concurrent appends without rehashing the ledger under lock (#618).
