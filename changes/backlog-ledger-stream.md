---
bump: patch
---

- Read long ledgers natively in `backlog` and board ranking: stream each segment through the shared ledger reader and cache archive lines, bounding what is kept instead of the file size.
