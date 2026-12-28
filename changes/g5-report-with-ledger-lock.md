---
bump: patch
---
- Serialize `report` duplicate checks in Python (`orch_ledger_writes.py`) on `.write.lock.sqlite` using `("event", "repo", "ref")` dedup keys so concurrent Python and TypeScript `report` calls never emit duplicate rows or notifications.
