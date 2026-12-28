---
bump: patch
---
- Ignore transiently unlinked (`st_nlink == 0`) SQLite sidecars during lock-database safety checks in `orch_ledger.py`.
