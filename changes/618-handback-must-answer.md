---
bump: patch
---
- Refuse a `--receipt` sidecar that contradicts the report natively on configured hosts, recording the same receipt row as Python; a blank or home sidecar path, an unsafe receipt archive, and a hybrid or ts engine with the ledger index on still defer to Python. After the ledger lock is taken, a failure stops with an action instead of falling back.
