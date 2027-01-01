---
bump: patch
---

- Add a ledger read that hashes the bytes it consumes, and a comparison that proves later that they are unchanged and returns only the rows after them, across at most one rotation. It covers ledgers with one stream. No command uses it yet.
