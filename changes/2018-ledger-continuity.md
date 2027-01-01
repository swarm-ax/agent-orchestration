---
bump: patch
---

- Add a ledger reader that hashes the bytes it consumes, and a check that proves later that they are unchanged and returns only the rows after them, across at most one rotation. No command uses it yet.
